// Same wording as the web app (src/lib/utils.ts → numberToWords), kept on the
// server so the stored "amount in words" always matches the stored total.
const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine',
  'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function underThousand(num: number): string {
  if (num === 0) return '';
  if (num < 20) return ones[num];
  if (num < 100) return tens[Math.floor(num / 10)] + (num % 10 ? ' ' + ones[num % 10] : '');
  const rest = num % 100;
  return ones[Math.floor(num / 100)] + ' Hundred' + (rest ? ' ' + underThousand(rest) : '');
}

export function paiseToWords(paise: number): string {
  if (paise <= 0) return '';
  let remaining = Math.floor(paise / 100);
  const decimal = paise % 100;
  const parts: string[] = [];
  for (const [size, label] of [[10_000_000, 'Crore'], [100_000, 'Lakh'], [1000, 'Thousand']] as const) {
    if (remaining >= size) {
      parts.push(underThousand(Math.floor(remaining / size)) + ' ' + label);
      remaining %= size;
    }
  }
  if (remaining > 0) parts.push(underThousand(remaining));
  let result = parts.join(' ');
  if (decimal > 0) result += ' and ' + underThousand(decimal) + ' Paise';
  return result.trim();
}
