export const LANGUAGES = { en: 'English', es: 'Español', fr: 'Français', nl: 'Nederlands' } as const;
export type Lang = keyof typeof LANGUAGES;
const D = {
  pay: ['Pay', 'Cobrar', 'Payer', 'Betalen'], hold: ['Hold', 'Guardar', 'Mettre en attente', 'Parkeren'], held: ['Held sales', 'Ventas guardadas', 'Ventes en attente', 'Geparkeerd'],
  returns: ['Returns', 'Devoluciones', 'Retours', 'Retouren'], price_check: ['Price check', 'Consultar precio', 'Vérifier prix', 'Prijscheck'], no_sale: ['No sale', 'Abrir cajón', 'Ouvrir tiroir', 'Lade open'],
  lock: ['Lock', 'Bloquear', 'Verrouiller', 'Vergrendelen'], total: ['Total', 'Total', 'Total', 'Totaal'], subtotal: ['Subtotal', 'Subtotal', 'Sous-total', 'Subtotaal'], tax: ['Tax', 'Impuesto', 'Taxe', 'Belasting'],
  discount: ['Discount', 'Descuento', 'Remise', 'Korting'], remaining: ['Remaining', 'Pendiente', 'Restant', 'Resterend'], change: ['Change', 'Cambio', 'Monnaie', 'Wisselgeld'], complete: ['Complete sale', 'Finalizar venta', 'Terminer la vente', 'Verkoop afronden'],
  search: ['Scan or search items', 'Escanear o buscar', 'Scanner ou chercher', 'Scan of zoek artikel'], customer: ['Customer', 'Cliente', 'Client', 'Klant'], empty_cart: ['Scan or tap an item to start', 'Escanee un artículo para empezar', 'Scannez un article pour commencer', 'Scan een artikel om te beginnen'],
  cash: ['Cash', 'Efectivo', 'Espèces', 'Contant'], card: ['Card', 'Tarjeta', 'Carte', 'Kaart'], store_credit: ['Store credit', 'Crédito', 'Avoir', 'Tegoed'], gift_card: ['Gift card', 'Tarjeta regalo', 'Carte cadeau', 'Cadeaukaart'], loyalty: ['Loyalty', 'Puntos', 'Fidélité', 'Punten'],
  house_account: ['House account', 'Cuenta', 'Compte client', 'Op rekening'], room_charge: ['Room charge', 'Cargo a habitación', 'Sur la chambre', 'Op kamer'], enter_pin: ['Enter your PIN', 'Ingrese su PIN', 'Entrez votre code', 'Voer pincode in'], close_drawer: ['Close drawer', 'Cerrar caja', 'Clôturer', 'Kas sluiten'],
  thank_you: ['Thank you!', '¡Gracias!', 'Merci !', 'Bedankt!'], training: ['Training mode', 'Modo práctica', 'Mode formation', 'Trainingsmodus'], tables: ['Tables', 'Mesas', 'Tables', 'Tafels'], fire: ['Send to kitchen', 'Enviar a cocina', 'Envoyer en cuisine', 'Naar keuken'],
} satisfies Record<string, [string, string, string, string]>;
export type TKey = keyof typeof D;
const IDX: Record<Lang, number> = { en: 0, es: 1, fr: 2, nl: 3 };
export const t = (k: TKey, lang: Lang = 'en'): string => D[k][IDX[lang] ?? 0];
