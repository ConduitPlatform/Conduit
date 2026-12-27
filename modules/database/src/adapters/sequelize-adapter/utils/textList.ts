import { isNil } from 'lodash-es';

// Lists of scalars are one text on MySQL, MariaDB and SQLite, joined with `;`. An item that
// is empty or holds a `;` is written with escape sequences, so that all other lists, and
// those of older versions, read the same. ESC starts them, since text hardly ever has one.
const ESCAPED: Record<string, string> = { '\u001b': '\u001b0', ';': '\u001b1' };
const PLAIN: Record<string, string> = { '0': '\u001b', '1': ';', '2': '' };
const EMPTY = '\u001b2';

export const encodeListItem = (item: unknown): string =>
  isNil(item) ? '' : String(item).replace(/[\u001b;]/g, char => ESCAPED[char]) || EMPTY;

export const encodeList = (items: unknown[]): string =>
  items.map(encodeListItem).join(';');

export const decodeList = (text: string): string[] =>
  text === ''
    ? []
    : text
        .split(';')
        .map(item => item.replace(/\u001b([012])/g, (_, code) => PLAIN[code]));
