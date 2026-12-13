const PDFDocument = require('pdfkit');
const Pays = require('../models/Pays');
const Livraison = require('../models/Livraison');
const ApiError = require('../utils/ApiError');
const livraisonService = require('./livraison.service');

const FORMAT_JOUR = /^\d{4}-\d{2}-\d{2}$/;
const NOIR = '#222222';
const GRIS = '#777777';
const BRUN = '#97643E';
const FILET = '#D8C7B0';

const nombre = (v) => Number(String(v === undefined || v === null || v === '' ? 0 : v)) || 0;
// Espaces ordinaires comme séparateur de milliers : l'espace insécable fine de
// Intl n'existe pas dans la police PDF de base.
const montant = (v) => Math.round(nombre(v)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

function jourLong(jour) {
  const t = new Date(`${jour}T12:00:00Z`).toLocaleDateString('fr-FR', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  });
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** Une ligne de la fiche à partir d'une livraison formatée (voir livraison.service.formater). */
function ligneFiche(l, symbole) {
  const c = l.commande;
  const client = c.client || {};
  const net = nombre(c.total) - nombre(c.reduction);
  // Colis livré : les montants d'avant la remise, sinon tout afficherait « Payé ».
  const avant = c.avant_livraison;
  const reste = nombre(avant ? avant.reste : c.reste_a_payer);
  const fraisDus = nombre(avant ? avant.frais_du : c.frais_livraison_du);
  const fraisStandard = nombre(c.frais_livraison_standard);
  const aPercevoir = reste + fraisDus;
  const articles = (c.lignes || []).map((p) => {
    const base = [p.produit, p.couleur, p.detail ? `(${p.detail})` : '', p.quantite > 1 ? `x${p.quantite}` : ''].filter(Boolean).join(' ');
    return p.personnalisation ? `${base} — « ${p.personnalisation} »` : base;
  });
  const telephones = String(client.telephone_whatsapp || '').split(/[/,;]/).map((t) => t.trim()).filter(Boolean);
  return {
    numero: c.numero,
    client: client.nom || 'Client sans nom',
    telephone: telephones.join('\n'),
    adresse: client.adresse || '—',
    articles: articles.join('\n') || '—',
    prixBijou: `${montant(net)}`,
    reste: reste > 0 ? montant(reste) : 'Payé',
    livraison: fraisDus > 0 ? montant(fraisDus) : (fraisStandard > 0 ? 'Payée' : '—'),
    aPercevoir: aPercevoir > 0 ? montant(aPercevoir) : '0',
    resteNum: reste,
    symbole,
  };
}

const COLONNES = [
  { cle: 'rang', titre: '#', largeur: 22, align: 'center' },
  { cle: 'numero', titre: 'Commande', largeur: 78 },
  { cle: 'client', titre: 'Client / Téléphone', largeur: 112 },
  { cle: 'adresse', titre: 'Adresse de livraison', largeur: 130 },
  { cle: 'articles', titre: 'Bijou(x)', largeur: 130 },
  { cle: 'prixBijou', titre: 'Prix du\nbijou', largeur: 52, align: 'right' },
  { cle: 'reste', titre: 'Reste à\npayer', largeur: 52, align: 'right' },
  { cle: 'livraison', titre: 'Livraison', largeur: 48, align: 'right' },
  { cle: 'aPercevoir', titre: 'À percevoir', largeur: 56, align: 'right', gras: true },
  { cle: 'emargement', titre: 'Livré /\nReçu', largeur: 74 },
];

/**
 * Fiche de livraison d'une journée (retour du 19/10/2026) : PDF A4 paysage à
 * remettre au livreur — une ligne par colis avec client, téléphone, adresse,
 * bijou(x), prix du bijou, reste à payer, frais de livraison et le montant à
 * percevoir, plus une colonne à cocher/signer. Tous les colis du jour figurent,
 * livrés compris : la fiche sert aussi à faire le point avec le livreur. Le total
 * est celui que SANAA doit recevoir (reste à payer, sans les frais de livraison).
 */
async function genererFiche({ jour, pays_id }) {
  if (!FORMAT_JOUR.test(String(jour || ''))) throw ApiError.badRequest('Jour invalide (format attendu : AAAA-MM-JJ)');
  if (!pays_id) throw ApiError.badRequest('Choisissez un pays pour générer la fiche de livraison');

  const pays = await Pays.findById(pays_id).populate('devise_locale_id', 'code symbole');
  if (!pays) throw ApiError.notFound('Pays introuvable');
  const symbole = pays.devise_locale_id ? pays.devise_locale_id.symbole || pays.devise_locale_id.code : '';

  const livraisons = await livraisonService.lister({ du: jour, au: jour, pays_id });
  const colis = livraisons.filter((l) => l.commande);
  if (colis.length === 0) throw ApiError.notFound('Aucune livraison prévue ce jour-là pour ce pays');

  // Un colis reprogrammé à une date ultérieure sans avoir été remis ce jour-là ne
  // doit pas compter comme livré ici, même si la commande l'est depuis.
  const reportes = new Set(
    (await Livraison.find({ pays_id, commande_id: { $in: colis.map((l) => l.commande._id) }, jour: { $gt: jour } }).select('commande_id'))
      .map((l) => String(l.commande_id))
  );
  const jourPasse = jour < new Date().toISOString().slice(0, 10);

  const lignes = colis.map((l, i) => {
    const reporte = !l.livree_le && reportes.has(String(l.commande._id));
    const livre = l.livree && !reporte;
    let emargement = jourPasse ? 'Non livré' : '';
    if (reporte) emargement = 'Reporté';
    if (livre) emargement = 'Livré';
    return { rang: String(i + 1), ...ligneFiche(l, symbole), livre, emargement };
  });
  const somme = (liste) => liste.reduce((s, l) => s + l.resteNum, 0);
  const totalARecevoir = somme(lignes);
  const livres = lignes.filter((l) => l.livre);
  const nonLivres = lignes.filter((l) => !l.livre);

  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 30, info: { Title: `Fiche de livraison ${jour}`, Author: 'SANAA' } });
  const morceaux = [];
  doc.on('data', (m) => morceaux.push(m));
  const fini = new Promise((resolve) => doc.on('end', resolve));

  const gauche = doc.page.margins.left;
  const largeurTotale = COLONNES.reduce((s, c) => s + c.largeur, 0);
  const bas = () => doc.page.height - doc.page.margins.bottom - 24;
  const PADDING = 4;

  function enteteDocument() {
    doc.fillColor(BRUN).font('Helvetica-Bold').fontSize(18).text('SANAA', gauche, 28, { continued: true });
    doc.fillColor(NOIR).font('Helvetica').fontSize(12).text(`   Fiche de livraison — ${pays.nom}`);
    doc.fillColor(GRIS).fontSize(10).text(`${jourLong(jour)}  ·  ${lignes.length} colis  ·  Total à recevoir : ${montant(totalARecevoir)} ${symbole}`, gauche, 50);
    return 70;
  }

  function enteteTableau(y) {
    doc.save().rect(gauche, y, largeurTotale, 26).fill(BRUN).restore();
    let x = gauche;
    doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(8);
    for (const col of COLONNES) {
      doc.text(col.titre, x + PADDING, y + 4, { width: col.largeur - 2 * PADDING, align: col.align || 'left', lineBreak: false });
      x += col.largeur;
    }
    return y + 26;
  }

  function hauteurLigne(l) {
    doc.font('Helvetica').fontSize(8.5);
    let h = 0;
    for (const col of COLONNES) {
      const texte = col.cle === 'client' ? `${l.client}\n${l.telephone}` : String(l[col.cle] || '');
      h = Math.max(h, doc.heightOfString(texte, { width: col.largeur - 2 * PADDING }));
    }
    return Math.max(h + 2 * PADDING, 34);
  }

  function dessinerLigne(l, y, h, pair) {
    if (pair) doc.save().rect(gauche, y, largeurTotale, h).fill('#FAF6F0').restore();
    let x = gauche;
    for (const col of COLONNES) {
      const opts = { width: col.largeur - 2 * PADDING, align: col.align || 'left' };
      if (col.cle === 'client') {
        doc.fillColor(NOIR).font('Helvetica-Bold').fontSize(8.5).text(l.client, x + PADDING, y + PADDING, opts);
        doc.fillColor(NOIR).font('Helvetica').fontSize(9).text(l.telephone, x + PADDING, doc.y, opts);
      } else if (col.cle === 'emargement' && !l.emargement) {
        doc.save().lineWidth(0.6).strokeColor(GRIS).rect(x + PADDING, y + PADDING + 2, 11, 11).stroke().restore();
        doc.save().lineWidth(0.4).strokeColor(FILET).moveTo(x + PADDING, y + h - PADDING - 4).lineTo(x + col.largeur - PADDING, y + h - PADDING - 4).stroke().restore();
      } else {
        doc.fillColor(NOIR).font(col.gras || col.cle === 'numero' ? 'Helvetica-Bold' : 'Helvetica').fontSize(col.cle === 'numero' ? 8.5 : 8.5)
          .text(String(l[col.cle] || ''), x + PADDING, y + PADDING, opts);
      }
      x += col.largeur;
    }
    doc.save().lineWidth(0.4).strokeColor(FILET).moveTo(gauche, y + h).lineTo(gauche + largeurTotale, y + h).stroke().restore();
  }

  let y = enteteDocument();
  y = enteteTableau(y);
  lignes.forEach((l, i) => {
    const h = hauteurLigne(l);
    if (y + h > bas()) {
      doc.addPage();
      y = enteteTableau(30);
    }
    dessinerLigne(l, y, h, i % 2 === 1);
    y += h;
  });

  // Total
  if (y + 56 > bas()) { doc.addPage(); y = 30; }
  y += 10;
  const droite = { width: largeurTotale, align: 'right' };
  doc.fillColor(NOIR).font('Helvetica-Bold').fontSize(11)
    .text(`Total à recevoir sur la journée : ${montant(totalARecevoir)} ${symbole}`, gauche, y, droite);
  if (livres.length > 0 || jourPasse) {
    doc.fontSize(9)
      .text(`Livrés : ${livres.length} colis, ${montant(somme(livres))} ${symbole}  ·  Non livrés : ${nonLivres.length} colis, ${montant(somme(nonLivres))} ${symbole}`, gauche, doc.y + 3, droite);
  }
  doc.fillColor(GRIS).font('Helvetica').fontSize(8)
    .text('« Total à recevoir » = somme des « Reste à payer », sans les frais de livraison. « À percevoir » = ce que le client verse (reste à payer + livraison). « Payé » / « Payée » : rien à demander au client.', gauche, doc.y + 4, droite);

  doc.end();
  await fini;
  return { buffer: Buffer.concat(morceaux), nomFichier: `fiche-livraison-${jour}-${pays.code}.pdf` };
}

module.exports = { genererFiche };
