// Shared by the desk preview, issued bill, HTML download and PDF download.
export const billText = {
  businessAddress: ['Business address', 240],
  contactLine: ['Shop contact or website', 120],
  terms: ['Returns or exchange terms', 400],
  footer: ['Thank-you message', 160],
} as const;

export const billSwitches = {
  showRowNumbers: 'Row numbers',
  showSku: 'SKU column',
  showEmptyDiscount: 'Discount column when unused',
  showFreeShipping: 'Shipping row when free',
  showContact: 'Customer phone and email',
  showChannel: 'Sale channel',
  showQuantity: 'Total item count',
} as const;

export type BillOptions = Record<keyof typeof billText, string> &
  Record<keyof typeof billSwitches, boolean>;

export const defaultBillOptions: BillOptions = {
  businessAddress: '',
  contactLine: '',
  terms: '',
  footer: 'Thank you for collecting with Tiny Kars.',
  showRowNumbers: true,
  showSku: true,
  showEmptyDiscount: true,
  showFreeShipping: true,
  showContact: true,
  showChannel: true,
  showQuantity: false,
};

export function billPresentation(
  settings: { printOptions?: Partial<BillOptions> },
  items: { quantity: number; discount_paise?: number }[],
) {
  const options = { ...defaultBillOptions, ...settings.printOptions };
  return {
    ...options,
    showDiscount:
      options.showEmptyDiscount || items.some((item) => Number(item.discount_paise) > 0),
    quantity: items.reduce((sum, item) => sum + Number(item.quantity), 0),
  };
}
