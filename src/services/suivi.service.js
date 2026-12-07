const Commande = require('../models/Commande');
const JournalActivite = require('../models/JournalActivite');
const ApiError = require('../utils/ApiError');
const { toDecimal, sum } = require('../utils/money');

// Message volontairement identique pour "commande introuvable" et "téléphone
// incorrect" : un point de suivi public ne doit jamais confirmer qu'un numéro
// de commande existe à quelqu'un qui ne connaît pas aussi le téléphone du
// client. Les numéros de commande sont séquentiels (CI-2026-000148...) donc
// triviaux à deviner ; le téléphone est la seule vraie barrière ici.
const MESSAGE_INTROUVABLE = "Aucune commande ne correspond à ce numéro et ce téléphone. Vérifiez les deux informations.";

const seulsChiffres = (s) => String(s || '').replace(/\D/g, '');

/**
 * Un même champ téléphone client peut contenir plusieurs numéros séparés par
 * "/" (saisie historique, ex. couple partageant une commande) — on compare
 * les 6 derniers chiffres de chaque candidat plutôt qu'une égalité stricte,
 * pour rester tolérant à l'indicatif pays ou aux espaces/tirets de saisie.
 */
function telephoneCorrespond(telephoneClient, telephoneSaisi) {
  const saisi = seulsChiffres(telephoneSaisi);
  if (saisi.length < 4) return false;
  const suffixeSaisi = saisi.slice(-6);
  return String(telephoneClient || '')
    .split('/')
    .map(seulsChiffres)
    .filter(Boolean)
    .some((candidat) => candidat.slice(-6) === suffixeSaisi || candidat.slice(-4) === saisi.slice(-4));
}

// Délais moyens (retour V0.1, 29/09/2026). Depuis le 06/12/2026 ils ne servent PLUS à
// afficher des dates au client (des clients prenaient l'« estimation » pour une date
// promise) : seules les vraies dates de chaque étape sont montrées. Ils servent
// uniquement à détecter qu'une commande a pris du retard, pour afficher un message d'excuse.
const UN_JOUR_MS = 24 * 60 * 60 * 1000;
const JOURS_FABRICATION = 7;
// Transit porté de 5 à 7 jours (retour du 07/11/2026) : à 5 jours, des clients
// écrivaient que le délai était dépassé alors que le colis arrivait dans les temps.
const JOURS_TRANSIT = 7;

function ajouterJours(date, jours) {
  return new Date(date.getTime() + jours * UN_JOUR_MS);
}

// Jamais de livraison le dimanche : si le jour estimé tombe un dimanche, on le
// décale au lundi suivant.
function prochainJourLivrable(date) {
  const d = new Date(date);
  if (d.getDay() === 0) d.setDate(d.getDate() + 1);
  return d;
}

const LIBELLES_FABRICATION = {
  A_produire: 'À produire',
  En_fabrication: 'En fabrication',
  Terminee: 'Terminée',
  Erreur: 'Erreur constatée',
};
const LIBELLES_LIVRAISON = {
  A_expedier: 'À expédier',
  Recue_en_pays: 'Reçue en pays',
  En_livraison: 'En livraison',
  Livree: 'Livrée',
  Retour_echec: 'Retour / échec de livraison',
};

const DESCRIPTIONS_ETAPES = {
  confirmee: 'Nous avons bien enregistré votre commande.',
  fabrication_lancee: 'Votre bijou est envoyé en fabrication : nos artisans le réalisent sur mesure.',
  fabrication_terminee: 'Votre bijou est fabriqué et personnalisé.',
  recue_en_pays: 'Le colis est arrivé dans le pays. La livraison ne peut commencer qu’à partir de cette étape.',
  en_livraison: 'Le livreur prend votre colis en charge et vous contacte.',
  livree: 'Vous avez reçu votre bijou.',
};

/**
 * Date réelle de chaque étape. Les commandes récentes portent leurs dates (champs
 * date_*) ; pour les plus anciennes — ou pour « Fabrication lancée », ajoutée le 06/12/2026 —
 * on retrouve le jour du changement de statut dans le journal d'activité. Une seule
 * requête, uniquement les statuts (pas les instantanés complets de la commande).
 */
async function datesDepuisJournal(commande) {
  const entrees = await JournalActivite.find(
    { entite: 'Commande', entite_id: commande._id },
    {
      date: 1,
      'avant.statut_commande': 1, 'apres.statut_commande': 1,
      'avant.statut_fabrication': 1, 'apres.statut_fabrication': 1,
      'avant.statut_livraison': 1, 'apres.statut_livraison': 1,
    }
  ).sort({ date: 1 }).lean();

  // `premiere` : on garde la 1re fois où le statut est atteint ; sinon la dernière (la remise en
  // « En livraison » ou « Terminée » après une reprise est le vrai jalon).
  const trouve = {};
  const noter = (cle, date, premiere) => {
    if (premiere && trouve[cle]) return;
    trouve[cle] = date;
  };
  entrees.forEach((e) => {
    const avant = e.avant || {};
    const apres = e.apres || {};
    const passe = (champ, valeur) => apres[champ] === valeur && avant[champ] !== valeur;
    if (passe('statut_commande', 'Confirmee')) noter('confirmee', e.date, false);
    if (passe('statut_fabrication', 'En_fabrication')) noter('fabrication_lancee', e.date, true);
    if (passe('statut_fabrication', 'Terminee')) noter('fabrication_terminee', e.date, false);
    if (passe('statut_livraison', 'Recue_en_pays')) noter('recue_en_pays', e.date, true);
    if (passe('statut_livraison', 'En_livraison')) noter('en_livraison', e.date, false);
    if (passe('statut_livraison', 'Livree')) noter('livree', e.date, false);
  });
  return trouve;
}

/**
 * Réduit les trois statuts internes (commande/fabrication/livraison) à un
 * parcours unique et lisible pour le client — il n'a pas à comprendre le
 * modèle de données interne, juste "où en est mon bijou".
 *
 * Retour du 06/12/2026 : le client ne reçoit plus aucune date « estimée », seulement la vraie
 * date de chaque étape déjà franchie. L'étape suivante est mise en évidence, sans date.
 */
function construireEtapes(commande, datesJournal = {}, maintenant = new Date()) {
  if (['Annulee', 'Refusee'].includes(commande.statut_commande)) {
    return {
      probleme: commande.statut_commande === 'Annulee' ? 'Cette commande a été annulée.' : 'Cette commande a été refusée.',
      etapes: [],
    };
  }

  // Erreur = défaut constaté APRÈS la fabrication : l'étape « lancée » est franchie, pas « terminée ».
  const fabricationRang = { A_produire: 0, En_fabrication: 1, Erreur: 1, Terminee: 2 }[commande.statut_fabrication] || 0;
  let livraisonRang = { A_expedier: 0, Recue_en_pays: 1, En_livraison: 2, Livree: 3 }[commande.statut_livraison];
  if (livraisonRang === undefined) {
    // Retour / échec : on garde les étapes réellement franchies avant le problème.
    livraisonRang = commande.date_debut_livraison ? 2 : commande.date_recue_en_pays ? 1 : 0;
  }

  const date = (champ, cle) => commande[champ] || datesJournal[cle] || null;
  const dates = {
    confirmee: datesJournal.confirmee || commande.createdAt,
    fabrication_lancee: date('date_fabrication_lancee', 'fabrication_lancee'),
    fabrication_terminee: date('date_fabrication_terminee', 'fabrication_terminee'),
    recue_en_pays: date('date_recue_en_pays', 'recue_en_pays'),
    en_livraison: date('date_debut_livraison', 'en_livraison'),
    livree: date('date_livraison', 'livree'),
  };

  const definitions = [
    ['confirmee', 'Commande confirmée', true],
    ['fabrication_lancee', 'Fabrication lancée', fabricationRang >= 1],
    ['fabrication_terminee', 'Fabrication terminée', fabricationRang >= 2],
    ['recue_en_pays', 'Reçue en pays', livraisonRang >= 1],
    ['en_livraison', 'En livraison', livraisonRang >= 2],
    ['livree', 'Livrée', livraisonRang >= 3],
  ];
  const premiereNonAtteinte = definitions.findIndex(([, , atteinte]) => !atteinte);
  const etapes = definitions.map(([cle, libelle, atteinte], i) => ({
    cle,
    libelle,
    atteinte,
    date: atteinte ? dates[cle] : null, // jamais de date pour une étape non franchie
    description: DESCRIPTIONS_ETAPES[cle],
    en_cours: i === premiereNonAtteinte,
  }));

  let probleme = null;
  if (commande.statut_fabrication === 'Erreur') {
    probleme = 'Un défaut a été constaté à la réception de votre bijou : nous vous recontactons pour la suite.';
  } else if (commande.statut_livraison === 'Retour_echec') {
    probleme = 'La livraison a rencontré un problème (absence, retour...) : nous vous recontactons pour la suite.';
  }

  // Estimations INTERNES (jamais envoyées au client) : servent seulement à repérer un retard.
  const fabricationEstimee = dates.fabrication_terminee || ajouterJours(commande.createdAt, JOURS_FABRICATION);
  const recueEstimee = dates.recue_en_pays || ajouterJours(fabricationEstimee, JOURS_TRANSIT);
  const livraisonEstimee = dates.livree || prochainJourLivrable(ajouterJours(recueEstimee, 1));

  const situation = situationClient(etapes, { fabricationEstimee, livraisonEstimee }, maintenant);
  return { probleme, etapes, situation };
}

// Messages d'excuse affichés au client quand le délai habituel est réellement dépassé (retour du 30/11/2026).
const EXCUSE_RETARD_TRANSIT = 'Nous sommes sincèrement désolés pour cette attente : ce délai n’est pas normal et nous comprenons votre inquiétude. Nous rencontrons actuellement des perturbations logistiques qui ont retardé l’arrivée de certains colis. Nous vérifions la situation de votre commande et revenons vers vous avec une mise à jour. Merci pour votre patience et votre compréhension.';
const EXCUSE_RETARD_FABRICATION = 'Nous sommes sincèrement désolés pour cette attente : ce délai n’est pas normal et nous comprenons votre inquiétude. Nous rencontrons actuellement un retard dans la fabrication de certaines commandes. Nous vérifions la situation de la vôtre et revenons vers vous avec une mise à jour. Merci pour votre patience et votre compréhension.';

// Jour calendaire (UTC = heure d'Abidjan) : on compare des jours, pas des heures.
function jourDe(date) {
  const d = new Date(date);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * Texte « où en est mon colis », dépendant de l'étape réellement atteinte. Aucune date n'est
 * affichée ici : tant que le colis n'est pas « Reçue en pays », la livraison ne peut pas avoir lieu.
 */
function situationClient(etapes, estimations, maintenant) {
  const atteinte = (cle) => etapes.find((e) => e.cle === cle).atteinte;
  const aujourdhui = jourDe(maintenant);
  const livraisonArrivee = jourDe(estimations.livraisonEstimee) <= aujourdhui;
  const livraisonDepassee = jourDe(estimations.livraisonEstimee) < aujourdhui;

  if (atteinte('livree')) {
    return { ton: 'ok', titre: 'Votre commande a été livrée', texte: 'Merci pour votre confiance ! Nous espérons que votre bijou vous plaît.' };
  }
  if (atteinte('en_livraison')) {
    return { ton: 'ok', titre: 'Votre colis est en cours de livraison', texte: 'Le livreur a pris votre colis en charge. Gardez votre téléphone allumé : il va vous contacter. Prévoyez le montant à régler (voir « Paiement » plus bas).' };
  }
  if (atteinte('recue_en_pays')) {
    return {
      ton: 'info',
      titre: 'Votre colis est arrivé dans le pays',
      texte: 'Nous avons bien reçu votre colis. Nous préparons sa livraison et nous vous contactons pour convenir du jour. Merci de garder votre téléphone disponible.',
      avertissement: livraisonDepassee
        ? 'Nous vous présentons nos excuses : votre colis est bien arrivé, mais sa livraison n’a pas encore été programmée. Nous vous contactons très vite pour convenir du jour. Merci pour votre patience et votre compréhension.'
        : null,
    };
  }
  if (atteinte('fabrication_terminee')) {
    return {
      ton: 'attente',
      titre: 'Votre bijou est terminé et en route vers votre pays',
      texte: 'La fabrication est terminée. Nous attendons maintenant que le colis arrive dans le pays. Tant que l’étape « Reçue en pays » n’est pas validée, la livraison ne peut pas avoir lieu.',
      avertissement: livraisonDepassee
        ? EXCUSE_RETARD_TRANSIT
        : livraisonArrivee
          ? 'Votre colis n’est pas encore arrivé dans le pays : il n’est donc pas encore possible de vous livrer. Les délais de transport peuvent varier. Dès que nous recevons le colis, nous vous contactons pour organiser la livraison (en général sous 24 h).'
          : null,
    };
  }
  const fabricationEnRetard = jourDe(estimations.fabricationEstimee) < aujourdhui ? EXCUSE_RETARD_FABRICATION : null;
  if (atteinte('fabrication_lancee')) {
    return {
      ton: 'info',
      titre: 'Votre bijou est en cours de fabrication',
      texte: 'Nos artisans fabriquent votre bijou sur mesure. Une fois terminé, il est expédié vers votre pays : comptez environ 7 jours de fabrication, puis environ 7 jours de transport. La livraison ne peut commencer qu’après la réception du colis dans le pays.',
      avertissement: fabricationEnRetard,
    };
  }
  return {
    ton: 'info',
    titre: 'Votre commande est confirmée',
    texte: 'Nous préparons le lancement de la fabrication de votre bijou sur mesure. Dès qu’elle est lancée, cette page affiche la date de lancement. Comptez ensuite environ 7 jours de fabrication, puis environ 7 jours de transport.',
    avertissement: fabricationEnRetard,
  };
}

/**
 * Suivi public d'une commande — accessible sans compte, avec numéro de
 * commande + téléphone du client comme seule vérification. Le téléphone saisi
 * est déjà la preuve que l'on parle au client lui-même, donc on lui confirme
 * ses propres coordonnées (nom, téléphone, adresse de livraison) et le détail
 * de personnalisation de son bijou (retour V0.1, 29/09/2026), puis (02/10/2026)
 * le détail financier de SA commande : prix, avance(s) déjà versée(s) et reste
 * à payer à la livraison. Jamais les paiements annulés ni qui les a saisis.
 */
async function suivre(numero, telephoneSaisi) {
  const numeroNormalise = String(numero || '').trim().toUpperCase();
  if (!numeroNormalise || !telephoneSaisi) throw ApiError.notFound(MESSAGE_INTROUVABLE);

  const commande = await Commande.findOne({ numero: numeroNormalise })
    .populate('client_id', 'nom telephone_whatsapp adresse')
    .populate('devise_id', 'symbole code')
    .populate('pays_id', 'frais_livraison')
    .populate('lignes.produit_id', 'nom');
  if (!commande) throw ApiError.notFound(MESSAGE_INTROUVABLE);

  const telephoneClient = commande.client_id ? commande.client_id.telephone_whatsapp : '';
  if (!telephoneCorrespond(telephoneClient, telephoneSaisi)) throw ApiError.notFound(MESSAGE_INTROUVABLE);

  const datesJournal = await datesDepuisJournal(commande);
  const { probleme, etapes, situation } = construireEtapes(commande, datesJournal);

  const paiementsValides = commande.paiements.filter((p) => !p.annule);
  const avance = sum(paiementsValides.map((p) => p.montant));
  const reduction = toDecimal(commande.reduction || 0);
  const totalNet = toDecimal(commande.total).minus(reduction);
  const reste = totalNet.minus(toDecimal(commande.ajustement_livraison || 0)).minus(avance);
  const devise = commande.devise_id ? commande.devise_id.symbole || commande.devise_id.code : '';
  // Frais de livraison du pays : dus en plus du solde, jusqu'à la livraison.
  // Un client qui a payé le bijou + les frais d'avance a un surplus : ce sont ses
  // frais de livraison déjà réglés, à déduire de ce qu'il reste à prévoir.
  const surplus = reste.isNegative() ? reste.negated().toNumber() : 0;
  const fraisStandard = Number(commande.pays_id && commande.pays_id.frais_livraison) || 0;
  const fraisLivraison = commande.statut_livraison === 'Livree' ? 0 : Math.max(0, fraisStandard - surplus);
  const resteNumber = reste.isNegative() ? 0 : reste.toNumber();

  return {
    numero: commande.numero,
    creee_le: commande.createdAt,
    statut_fabrication_libelle: LIBELLES_FABRICATION[commande.statut_fabrication],
    statut_livraison_libelle: LIBELLES_LIVRAISON[commande.statut_livraison],
    probleme,
    etapes,
    situation: situation || null,
    client: commande.client_id
      ? {
          nom: commande.client_id.nom,
          telephone_whatsapp: commande.client_id.telephone_whatsapp,
          adresse: commande.client_id.adresse,
        }
      : null,
    finances: {
      devise,
      total: toDecimal(commande.total).toNumber(),
      reduction: reduction.toNumber(),
      total_net: totalNet.toNumber(),
      avance: avance.toNumber(),
      reste_a_payer: resteNumber,
      frais_livraison: fraisLivraison,
      frais_regles: surplus,
      a_prevoir_livraison: resteNumber + fraisLivraison,
      paiements: paiementsValides.map((p) => ({
        date: p.date_paiement,
        montant: toDecimal(p.montant).toNumber(),
        type: p.type,
        moyen: p.moyen_paiement,
      })),
    },
    articles: commande.lignes.map((l) => ({
      produit: l.produit_id && l.produit_id.nom ? l.produit_id.nom : 'Bijou personnalisé',
      couleur: l.couleur_choisie || undefined,
      detail: l.detail_variante || undefined,
      quantite: l.quantite,
      prix_unitaire: toDecimal(l.prix_unitaire_applique).toNumber(),
      sous_total: toDecimal(l.sous_total).toNumber(),
      personnalisation: (l.personnalisation || []).map((p) => p.texte).filter(Boolean).join(' / ') || undefined,
    })),
  };
}

module.exports = { suivre, construireEtapes };
