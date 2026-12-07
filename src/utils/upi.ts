export const UPI_ID_REGEX = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/;

export function isValidUpiId(upiId: string): boolean {
  return UPI_ID_REGEX.test(upiId.trim());
}

export function formatPaiseToInr(paise: bigint): string {
  const isNegative = paise < 0n;
  const abs = isNegative ? -paise : paise;
  const rupees = abs / 100n;
  const rem = abs % 100n;
  const formattedRupees = Number(rupees).toLocaleString('en-IN');
  const suffix = rem > 0n ? `.${rem.toString().padStart(2, '0')}` : '';
  return `${isNegative ? '-' : ''}₹${formattedRupees}${suffix}`;
}

export function buildUpiPaymentUri(params: {
  upiId: string;
  payeeName: string;
  amountPaise: bigint;
  invoiceNumber: string;
}): string {
  const pa = params.upiId.trim();
  const pn = encodeURIComponent(params.payeeName.trim() || 'Merchant');
  const rupees = params.amountPaise / 100n;
  const rem = params.amountPaise % 100n;
  const am = `${rupees.toString()}.${rem.toString().padStart(2, '0')}`;
  const tn = encodeURIComponent(`Invoice ${params.invoiceNumber.trim()}`);
  return `upi://pay?pa=${encodeURIComponent(pa)}&pn=${pn}&am=${am}&cu=INR&tn=${tn}`;
}

export function buildUpiFollowUpMessage(params: {
  customerName: string;
  businessName: string;
  invoiceNumber: string;
  amountPaise: bigint;
  dueDateStr: string;
  upiId: string;
  upiUri: string;
}): string {
  const amountFormatted = formatPaiseToInr(params.amountPaise);
  return `Hello ${params.customerName}, payment reminder from ${params.businessName} for Invoice ${params.invoiceNumber} (${amountFormatted}, due ${params.dueDateStr}). Pay via UPI ID ${params.upiId} or tap: ${params.upiUri}`;
}
