const STARTS_FORMULA = /^(?:[\t\r\n]|\s*[=+\-@])/u;
const SEPARATORS = new Set([';', '\t', '\r', '\n']);
const FORMULA_STARTS = new Set(['=', '+', '-', '@']);
const KEEPS_CELL_EMPTY = /[\s"]/u;

export function spreadsheetText(text: string): string {
  let escaped = STARTS_FORMULA.test(text) ? "'" : '';
  let copied = 0;
  let atCellStart = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (SEPARATORS.has(char)) atCellStart = true;
    else if (atCellStart && FORMULA_STARTS.has(char)) {
      escaped += `${text.slice(copied, index)}'`;
      copied = index;
      atCellStart = false;
    } else if (atCellStart) atCellStart = KEEPS_CELL_EMPTY.test(char);
  }
  return escaped + text.slice(copied);
}
