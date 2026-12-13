const Livraison = require('../models/Livraison');
const Commande = require('../models/Commande');
const ApiError = require('../utils/ApiError');
const commandeService = require('./commande.service');
const { toDecimal, toDecimal128 } = require('../utils/money');

// Statuts de commande à partir desquels une livraison peut être (re)planifiée :
// jamais livrée/en cours (Recue_en_pays) ou déjà tentée sans succès (Retour_echec,
// re-planifiable après un nouvel essai).
const STATUTS_LIVRAISON_PLANIFIABLES = ['Recue_en_pays', 'Retour_echec'];

const FORMAT_JOUR = /^\d{4}-\d{2}-\d{2}$/;

function verifierJour(jour, libelle = 'Date') {
  if (!FORMAT_JOUR.test(String(jour || '')) || Number.isNaN(new Date(`${jour}T00:00:00Z`).getTime())) {
    throw ApiError.badRequest(`${libelle} invalide (format attendu : AAAA-MM-JJ)`);
  }
}

const POPULATE_COMMANDE = {
  path: 'commande_id',
  populate: [
    { path: 'client_id', select: 'nom telephone_whatsapp adresse' },
    { path: 'pays_id', select: 'code nom frais_livraison' },
    { path: 'lignes.produit_id', select: 'nom' },
  ],
};

/**
 * Reste à payer et frais dus tels qu'avant la remise d'un colis livré : le solde
 * encaissé à la livraison ramène le reste à zéro, alors que la fiche (point avec
 * le livreur) a besoin du montant qui était à percevoir. Sont ignorés les soldes
 * saisis au moment de la livraison ou après ; sans horodatage sur l'entrée
 * (commande passée « Livrée » à la main), ceux du jour de la tournée ou après.
 */
function montantsAvantLivraison(obj, livraison, fraisStandard) {
  const seuil = livraison.livree_le
    ? new Date(livraison.livree_le).getTime() - 5 * 60 * 1000
    : new Date(`${livraison.jour}T00:00:00Z`).getTime();
  const dejaRegle = (obj.paiements || [])
    .filter((p) => !p.annule && !(p.type === 'solde' && new Date(p.date_paiement).getTime() >= seuil))
    .reduce((s, p) => s.plus(toDecimal(p.montant)), toDecimal(0));
  const reste = toDecimal(obj.total).minus(toDecimal(obj.reduction || 0)).minus(dejaRegle);
  const surplus = reste.isNegative() ? reste.negated().toNumber() : 0;
  return {
    reste: (reste.isNegative() ? toDecimal(0) : reste).toFixed(2),
    frais_du: Math.max(0, fraisStandard - surplus),
  };
}

function formater(livraison) {
  const c = livraison.commande_id;
  // Le statut de la commande fait foi (retour terrain 05/10/2026) : si l'équipe
  // remet la commande « En livraison » à la main pour faire refaire la
  // livraison, l'entrée ne doit plus s'afficher « Livrée » — et inversement une
  // commande livrée par un autre chemin est bien livrée. Le drapeau de l'entrée
  // ne sert de repli que si la commande a été supprimée.
  const livree = c && c.numero ? c.statut_livraison === 'Livree' : !!livraison.livree;
  const base = {
    _id: livraison._id,
    jour: livraison.jour,
    createdAt: livraison.createdAt,
    livree,
    livree_le: livree ? livraison.livree_le || null : null,
    livree_par: livree && livraison.livree_par && livraison.livree_par.nom ? livraison.livree_par.nom : null,
    montant_recu: livree ? String(livraison.montant_recu || 0) : '0',
    frais_livraison: livree ? String(livraison.frais_livraison || 0) : '0',
    // Anciennes livraisons (avant la règle de caisse) : pas de total stocké, il
    // se déduit de la part SANAA + frais gardés.
    total_recu_client: livree
      ? String(Number(String(livraison.total_recu_client || 0)) || Number(String(livraison.montant_recu || 0)) + Number(String(livraison.frais_livraison || 0)))
      : '0',
    surcout_livraison: livree ? String(livraison.surcout_livraison || 0) : '0',
  };
  // Commande supprimée depuis : l'entrée reste visible pour pouvoir être retirée.
  if (!c || !c.numero) return { ...base, commande: null };

  const obj = commandeService.avecResteAPayer(c);
  // Frais de livraison : tarif standard du pays, déjà réglés d'avance en tout
  // ou partie si le client a versé plus que le prix du bijou (surplus). Ce qui
  // reste dû est proposé au livreur comme valeur par défaut, qu'il peut changer
  // (livraison à 2000, expédition à 3000...).
  const fraisStandard = Number(obj.pays_id && obj.pays_id.frais_livraison) || 0;
  const surplus = Number(obj.surplus_regle) || 0;
  return {
    ...base,
    commande: {
      _id: obj._id,
      numero: obj.numero,
      pays: obj.pays_id ? obj.pays_id.code : null,
      statut_commande: obj.statut_commande,
      statut_livraison: obj.statut_livraison,
      total: String(obj.total),
      reduction: String(obj.reduction || 0),
      reste_a_payer: obj.reste_a_payer,
      surplus_regle: obj.surplus_regle,
      frais_livraison_standard: fraisStandard,
      frais_livraison_du: Math.max(0, fraisStandard - surplus),
      avant_livraison: livree ? montantsAvantLivraison(obj, livraison, fraisStandard) : null,
      client: obj.client_id
        ? {
            nom: obj.client_id.nom,
            telephone_whatsapp: obj.client_id.telephone_whatsapp,
            adresse: obj.client_id.adresse,
          }
        : null,
      lignes: obj.lignes.map((l) => ({
        produit: l.produit_id && l.produit_id.nom ? l.produit_id.nom : 'Produit',
        couleur: l.couleur_choisie,
        detail: l.detail_variante,
        quantite: l.quantite,
        personnalisation: (l.personnalisation || []).map((p) => p.texte).filter(Boolean).join(' / '),
      })),
    },
  };
}

/** Livraisons prévues entre deux jours inclus (grille du calendrier), triées par jour. */
async function lister({ du, au, pays_id, commande_id } = {}) {
  const filtre = {};
  if (pays_id) filtre.pays_id = pays_id;
  if (commande_id) filtre.commande_id = commande_id;
  if (du || au) {
    filtre.jour = {};
    if (du) {
      verifierJour(du, 'Date de début');
      filtre.jour.$gte = du;
    }
    if (au) {
      verifierJour(au, 'Date de fin');
      filtre.jour.$lte = au;
    }
  }
  const livraisons = await Livraison.find(filtre)
    .populate(POPULATE_COMMANDE)
    .populate('livree_par', 'nom')
    .sort({ jour: 1, createdAt: 1 });
  return livraisons.map(formater);
}

/**
 * Prévoit la livraison d'une commande un jour donné. Une commande annulée/refusée ne
 * se livre pas ; une même commande ne peut figurer qu'une fois par jour. Retourne aussi
 * les autres jours où elle est déjà prévue, pour que l'écran puisse le signaler.
 */
async function planifier({ commande_id, jour }, req) {
  verifierJour(jour);
  if (!commande_id) throw ApiError.badRequest('Commande requise');

  const commande = await Commande.findById(commande_id);
  if (!commande) throw ApiError.notFound('Commande introuvable');
  if (['Annulee', 'Refusee'].includes(commande.statut_commande)) {
    throw ApiError.conflict('Une commande annulée ou refusée ne peut pas être planifiée en livraison');
  }
  // Une commande ne se planifie en livraison qu'une fois fabriquée, et si elle n'a
  // pas déjà été livrée / n'est pas déjà en cours de livraison ailleurs (retour
  // V0.1) : avant, il n'y a rien à livrer physiquement ; Retour_echec reste
  // planifiable (nouvelle tentative).
  if (
    commande.statut_fabrication !== 'Terminee' ||
    !STATUTS_LIVRAISON_PLANIFIABLES.includes(commande.statut_livraison)
  ) {
    throw ApiError.conflict(
      "Cette commande ne peut être planifiée en livraison que lorsque sa fabrication est Terminée et qu'elle est Reçue en pays (ou suite à un échec de livraison)"
    );
  }

  const autres = await Livraison.find({ commande_id: commande._id, jour: { $ne: jour } })
    .select('jour')
    .sort({ jour: 1 });

  let livraison;
  try {
    livraison = await Livraison.create({
      commande_id: commande._id,
      pays_id: commande.pays_id,
      jour,
      cree_par: req.user.id,
    });
  } catch (err) {
    if (err.code === 11000) throw ApiError.conflict('Cette commande est déjà prévue en livraison ce jour-là');
    throw err;
  }

  // Remise au livreur = passage en "En livraison" (retour V0.1, 26/09/2026) : le
  // client suit désormais sa commande comme "en livraison" sans action manuelle
  // supplémentaire de l'équipe.
  if (commande.statut_livraison !== 'En_livraison') {
    await commandeService.changerStatutLivraison(commande._id, 'En_livraison');
  }

  const complete = await Livraison.findById(livraison._id).populate(POPULATE_COMMANDE).populate('livree_par', 'nom');
  return { ...formater(complete), autres_jours: autres.map((a) => a.jour) };
}

/**
 * Retire une livraison du calendrier (report ou livraison non effectuée). Si la
 * commande n'a plus aucune autre livraison active planifiée ailleurs et n'a pas
 * progressé depuis (toujours "En livraison"), elle repasse "Reçue en pays" — sinon
 * un retrait laisserait la commande bloquée "en livraison" sans plan associé.
 */
async function retirer(id) {
  const livraison = await Livraison.findById(id);
  if (!livraison) throw ApiError.notFound('Livraison introuvable');
  const commandeCible = await Commande.findById(livraison.commande_id);
  if (commandeCible && commandeCible.statut_livraison === 'Livree') {
    throw ApiError.conflict('Cette livraison est déjà marquée livrée, elle ne peut plus être retirée');
  }

  // findOneAndDelete (et non deleteOne d'instance) pour que le journal d'activité
  // enregistre la suppression et son auteur.
  await Livraison.findOneAndDelete({ _id: livraison._id, pays_id: livraison.pays_id });

  const autrePlanActif = await Livraison.exists({ commande_id: livraison.commande_id, livree: false });
  if (!autrePlanActif) {
    const commande = await Commande.findById(livraison.commande_id);
    if (commande && commande.statut_livraison === 'En_livraison') {
      await commandeService.changerStatutLivraison(commande._id, 'Recue_en_pays');
    }
  }

  return { _id: livraison._id, jour: livraison.jour };
}

/**
 * Marque une livraison comme effectuée : encaisse le solde payé par le client
 * (vrai paiement sur la commande, comme depuis l'écran commande — impacte le
 * reste à payer) et enregistre séparément les frais de livraison perçus par le
 * livreur, qui n'en font jamais partie (retour V0.1, 26/09/2026).
 */
async function marquerLivree(id, { montant_recu, total_recu_client, moyen_paiement, frais_livraison }, req) {
  const livraison = await Livraison.findById(id);
  if (!livraison) throw ApiError.notFound('Livraison introuvable');
  const commandeCible = await Commande.findById(livraison.commande_id).populate('pays_id', 'frais_livraison');
  if (!commandeCible) throw ApiError.notFound('Commande introuvable');
  // Refaire une livraison est permis tant que la commande n'est plus Livrée :
  // l'équipe la remet « En livraison » pour que le livreur ressaisisse.
  if (commandeCible.statut_livraison === 'Livree') throw ApiError.conflict('Cette livraison est déjà marquée livrée');

  const frais = toDecimal(frais_livraison || 0);
  if (frais.lt(0)) throw ApiError.badRequest('Les montants ne peuvent pas être négatifs');

  // Règle de caisse (06/10/2026) : le client paie le montant annoncé (solde +
  // frais standard) ; le livreur garde les frais réels de sa zone ; SANAA
  // encaisse le reste (total reçu - frais gardés). L'écart entre frais réels et
  // frais annoncés est supporté par SANAA : il solde d'autant la commande
  // (ajustement_livraison) au lieu de rester « à payer ».
  // Ancien format (montant_recu = solde seul, frais en plus) conservé pour un
  // écran resté ouvert pendant la mise à jour.
  let montant;
  let total;
  let ajustement = toDecimal(0);
  if (total_recu_client !== undefined && total_recu_client !== null) {
    total = toDecimal(total_recu_client);
    if (total.lt(0)) throw ApiError.badRequest('Les montants ne peuvent pas être négatifs');
    if (frais.gt(total)) throw ApiError.badRequest('Les frais de livraison ne peuvent pas dépasser le montant reçu du client');
    montant = total.minus(frais);
    const fraisStandard = toDecimal(commandeCible.pays_id && commandeCible.pays_id.frais_livraison ? commandeCible.pays_id.frais_livraison : 0);
    const surplus = toDecimal(commandeService.avecResteAPayer(commandeCible).surplus_regle);
    const fraisAnnonces = fraisStandard.minus(surplus).gt(0) ? fraisStandard.minus(surplus) : toDecimal(0);
    ajustement = frais.minus(fraisAnnonces);
  } else {
    montant = toDecimal(montant_recu || 0);
    if (montant.lt(0)) throw ApiError.badRequest('Les montants ne peuvent pas être négatifs');
    total = montant.plus(frais);
  }
  if (total.gt(0) && !String(moyen_paiement || '').trim()) {
    throw ApiError.badRequest('Indiquez le moyen de paiement reçu');
  }

  if (montant.gt(0)) {
    await commandeService.enregistrerPaiement(
      livraison.commande_id,
      { type: 'solde', montant: montant.toString(), moyen_paiement },
      req
    );
  }
  await commandeService.changerStatutLivraison(livraison.commande_id, 'Livree');
  if (!ajustement.isZero()) {
    const aSolder = await Commande.findById(livraison.commande_id);
    aSolder.ajustement_livraison = toDecimal128(ajustement);
    await aSolder.save();
  }

  livraison.livree = true;
  livraison.livree_le = new Date();
  livraison.livree_par = req.user.id;
  livraison.montant_recu = toDecimal128(montant);
  livraison.frais_livraison = toDecimal128(frais);
  livraison.total_recu_client = toDecimal128(total);
  livraison.surcout_livraison = toDecimal128(ajustement);
  await livraison.save();

  const complete = await Livraison.findById(livraison._id).populate(POPULATE_COMMANDE).populate('livree_par', 'nom');
  return formater(complete);
}

/** Signale une tentative de livraison infructueuse (absence, échec...) : la commande redevient planifiable pour une nouvelle tentative. */
async function signalerProbleme(id, req) {
  const livraison = await Livraison.findById(id);
  if (!livraison) throw ApiError.notFound('Livraison introuvable');
  const commandeCible = await Commande.findById(livraison.commande_id);
  if (commandeCible && commandeCible.statut_livraison === 'Livree') throw ApiError.conflict('Cette livraison est déjà marquée livrée');

  await commandeService.changerStatutLivraison(livraison.commande_id, 'Retour_echec');

  const complete = await Livraison.findById(livraison._id).populate(POPULATE_COMMANDE).populate('livree_par', 'nom');
  return formater(complete);
}

module.exports = { lister, planifier, retirer, marquerLivree, signalerProbleme };
