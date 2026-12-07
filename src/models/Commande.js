const mongoose = require('mongoose');
const { Schema } = mongoose;
const paysScopePlugin = require('../plugins/paysScopePlugin');
const activityLogPlugin = require('../plugins/activityLogPlugin');

// Une ligne = un produit personnalisé commandé, prix figé à la création
// (sections 5 et 24 du cahier de cadrage, section 3.5 et 3.9 de l'architecture).
// prix_unitaire_applique et devise_id sont `immutable` : Mongoose rejette toute
// tentative de modification après la création initiale du sous-document.
const LigneCommandeSchema = new Schema(
  {
    produit_id: { type: Schema.Types.ObjectId, ref: 'Produit', required: true },
    variante_id: { type: Schema.Types.ObjectId, required: true },
    couleur_choisie: { type: String },
    // Précision de variante non couverte par le catalogue (ex. le mois pour
    // COLLIER FLEUR DU MOIS & PRENOM, "cheville" pour un bracelet porté en
    // pied) — affichée accolée au modèle dans les exports interne/usine pour
    // que l'usine sache exactement quoi fabriquer (retour V0.1).
    detail_variante: { type: String, trim: true },
    personnalisation: {
      type: [{ texte: String, police: String, position: Number }],
      default: [],
    },
    quantite: { type: Number, required: true, min: 1 },
    prix_unitaire_applique: { type: Schema.Types.Decimal128, required: true, immutable: true },
    devise_id: { type: Schema.Types.ObjectId, ref: 'Devise', immutable: true },
    sous_total: { type: Schema.Types.Decimal128, required: true },
  },
  { _id: true, timestamps: true }
);

// Chaque avance/solde est un paiement historisé et daté (section 7 du cadrage).
// montant et date_paiement sont immutables : une correction s'exprime par un
// nouveau paiement (éventuellement négatif), jamais par une édition rétroactive
// (section 3.5, 3.9, 6.2).
const PaiementSchema = new Schema(
  {
    moyen_paiement: { type: String, required: true },
    type: { type: String, enum: ['avance', 'solde'], required: true },
    montant: { type: Schema.Types.Decimal128, required: true, immutable: true },
    date_paiement: { type: Date, required: true, immutable: true, default: Date.now },
    reference: { type: String },
    saisi_par: { type: Schema.Types.ObjectId, ref: 'Utilisateur' },
    annule: { type: Boolean, default: false },
    annule_par: { type: Schema.Types.ObjectId, ref: 'Utilisateur' },
    annule_le: { type: Date },
  },
  { _id: true, timestamps: true }
);

const CommandeSchema = new Schema(
  {
    numero: { type: String, required: true, unique: true, index: true },
    pays_id: { type: Schema.Types.ObjectId, ref: 'Pays', required: true, index: true },
    client_id: { type: Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
    // Simplifié à la demande de SANAA (retour V0.1) : uniquement les deux canaux
    // réellement utilisés, Site web par défaut (WhatsApp reste sélectionnable).
    canal_vente: { type: String, enum: ['WhatsApp', 'Site web'], default: 'Site web' },
    campagne_id: { type: Schema.Types.ObjectId, ref: 'CampagneMarketing' },

    // Point 1, section 1. Retour V0.1 : la saisie rapide crée directement une
    // commande confirmée (le flux réel de SANAA saisit des ventes déjà actées,
    // pas des brouillons) — Nouvelle/Refusee restent possibles pour un usage
    // manuel ultérieur mais ne sont plus la valeur par défaut.
    statut_commande: {
      type: String,
      enum: ['Nouvelle', 'Confirmee', 'Annulee', 'Refusee'],
      default: 'Confirmee',
      index: true,
    },
    // Parcours de fabrication (retour du 03/10/2026) : À produire à la création,
    // puis passage manuel à En_fabrication quand la commande est envoyée à
    // l'usine, Terminée quand l'usine a fini, ou Erreur en cas de défaut.
    statut_fabrication: {
      type: String,
      enum: ['A_produire', 'En_fabrication', 'Terminee', 'Erreur'],
      default: 'A_produire',
    },
    statut_livraison: {
      type: String,
      enum: ['A_expedier', 'Recue_en_pays', 'En_livraison', 'Livree', 'Retour_echec'],
      default: 'A_expedier',
    },

    total: { type: Schema.Types.Decimal128, required: true, default: 0 },
    // Réduction optionnelle sur le total de la commande (retour V0.1) — dans la
    // devise de la commande, déduite du total pour le calcul du reste à payer.
    reduction: { type: Schema.Types.Decimal128, default: 0 },
    // Écart de frais de livraison supporté par SANAA (06/10/2026) : le client
    // paie le montant annoncé (solde + frais standard) mais le livreur peut
    // garder davantage (zone à 2000, expédition à 3000...). La différence est
    // retirée de ce que SANAA encaisse, pas du client ni du livreur : elle
    // solde d'autant le reste à payer. Négatif si le livreur a gardé moins.
    ajustement_livraison: { type: Schema.Types.Decimal128, default: 0 },
    devise_id: { type: Schema.Types.ObjectId, ref: 'Devise' },
    commentaires: { type: String },
    cree_par: { type: Schema.Types.ObjectId, ref: 'Utilisateur' },

    // Horodatage des jalons clés (retour V0.1 : SANAA veut savoir "quand" pour
    // chaque étape, pas seulement l'état courant). Renseignés automatiquement
    // par commande.service.js à chaque transition concernée.
    // Jour où la commande est passée « En fabrication » (suivi client du 06/12/2026 :
    // chaque étape affiche sa vraie date). Absente des commandes plus anciennes : le
    // service de suivi la retrouve alors dans le journal d'activité.
    date_fabrication_lancee: { type: Date },
    date_fabrication_terminee: { type: Date },
    date_fabrication_erreur: { type: Date },
    date_recue_en_pays: { type: Date },
    date_debut_livraison: { type: Date },
    date_livraison: { type: Date },
    date_retour_echec: { type: Date },

    lignes: { type: [LigneCommandeSchema], default: [] },
    paiements: { type: [PaiementSchema], default: [] },
  },
  { timestamps: true }
);

CommandeSchema.index({ pays_id: 1, createdAt: -1 });
CommandeSchema.index({ pays_id: 1, statut_commande: 1 });
// « À traiter » et filtres de statut de l'écran Commandes.
CommandeSchema.index({ pays_id: 1, statut_commande: 1, statut_livraison: 1, statut_fabrication: 1 });
// Encaissements du jour : recherche des paiements par date.
CommandeSchema.index({ pays_id: 1, 'paiements.date_paiement': 1 });

CommandeSchema.plugin(paysScopePlugin);
CommandeSchema.plugin(activityLogPlugin, { entite: 'Commande' });

module.exports = mongoose.model('Commande', CommandeSchema);
module.exports.LigneCommandeSchema = LigneCommandeSchema;
module.exports.PaiementSchema = PaiementSchema;
