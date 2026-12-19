// Every scrub rule, with invented names and numbers only.
import { describe, expect, it } from 'vitest';
import {
  FALLBACK_DESCRIPTION,
  cleanOwnerWords,
  describeRemoved,
  guardText,
  guardTyped,
  looksIdentifying,
  ownerWordSet,
  scrubDescription,
  scrubDetailed,
} from '../src/core/privacy';

const scrub = (t: string, amount?: number, ownerWords?: string[]) => scrubDescription(t, ownerWords, amount);

describe('card and account numbers', () => {
  it.each([
    ['VISA ****1234', 'Visa'],
    ['XXXX XXXX XXXX 4321 AMAZON.CA', 'Amazon.ca'],
    ['xxxx-9876 PETRO-CANADA', 'Petro-Canada'],
    ['**** **** **** 5544 SOBEYS', 'Sobeys'],
    ['•••• 3141 METRO', 'Metro'],
    ['4520 1234 5678 9012 STARBUCKS', 'Starbucks'],
    ['4520-1234-5678-9012 STARBUCKS', 'Starbucks'],
    ['4520123456789012 STARBUCKS', 'Starbucks'],
    ['CARD 4537 12** **** 9012 PURCHASE', 'Card Purchase'],
    ['Loblaws acct 0098765', 'Loblaws acct'],
    ['DOLLARAMA 1 234 567', 'Dollarama'],
    ['Ｖｉｓａ １２３４ ５６７８', 'Visa'], // full-width digits are still digits
    ['CHQ 00451', 'CHQ'],
  ])('%s → %s', (raw, out) => {
    expect(scrub(raw)).toBe(out);
    expect(looksIdentifying(scrub(raw))).toBe(false);
  });

  it('labels card numbers and other long numbers', () => {
    expect(scrubDetailed('VISA ****1234').removed).toEqual({ 'card numbers': 1 });
    expect(scrubDetailed('4520 1234 5678 9012 X SHOP').removed).toEqual({ 'card numbers': 1 });
    expect(scrubDetailed('SHOP 98765').removed).toEqual({ 'account or reference numbers': 1 });
  });

  it('keeps words that only look like masks', () => {
    expect(scrub('XXL CLOTHING')).toBe('XXL Clothing');
    expect(scrub('SQ *BLUE BOTTLE')).toBe('SQ *Blue Bottle');
  });
});

describe('contact details and codes', () => {
  it.each([
    ['refund fake.person+bank@example.org', 'refund', 'emails'],
    ['CALL 416-555-0142 SHOP', 'Call Shop', 'phone numbers'],
    ['CALL (647) 555 0123 SHOP', 'Call Shop', 'phone numbers'],
    ['CALL +1 905.555.0177 SHOP', 'Call Shop', 'phone numbers'],
    ['M5V 2T6 COSTCO', 'Costco', 'postal codes'],
    ['COSTCO K1A0B1', 'Costco', 'postal codes'],
    ['SHELL 1234 YONGE ST TORONTO', 'Shell Toronto', 'addresses'],
    ['FLOWERS 77 Maple Grove Crescent', 'Flowers', 'addresses'],
    ['DELI 12-345 Queen Street West', 'Deli', 'addresses'],
    ['Suite 4B Office Co', 'Office Co', 'addresses'],
    ['PO BOX 4411 RENT CO', 'Rent Co', 'addresses'],
    ['REF 8X2K9P GOODLIFE', 'Goodlife', 'reference codes'],
    ['GOODLIFE ref: QWERTY', 'Goodlife', 'reference codes'],
    ['Conf# AB12CD NETFLIX.COM', 'Netflix.com', 'reference codes'],
    ['TRACE NO. 555123 HYDRO', 'Hydro', 'reference codes'],
    ['Authorization 7Y7Y7Y GYM', 'Gym', 'reference codes'],
    ['AMZN Mktp CA*2K3LZ0', 'Amzn Mktp', 'reference codes'],
  ])('%s → %s (%s)', (raw, out, kind) => {
    const r = scrubDetailed(raw);
    expect(r.text).toBe(out);
    expect(Object.keys(r.removed)).toContain(kind);
  });

  it('keeps words that merely start like a keyword', () => {
    expect(scrub('REFUND - BEST BUY')).toBe('Refund - Best Buy');
    expect(scrub('PARKING AUTHORITY')).toBe('Parking Authority');
  });
});

describe('e-transfers and person-to-person money never keep a name', () => {
  it.each([
    ['Interac e-Transfer sent ZORAN KOVALENKO', 'E-transfer sent'],
    ['INTERAC E-TRANSFER RECEIVED Quillon Barnaby CA9xT4mQ2z', 'E-transfer received'],
    ['e-Transfer - Autodeposit MARISOL FENWICK-OYELARAN', 'E-transfer received'],
    ['E-TRANSFER TO Bex Arkwright', 'E-transfer sent'],
    ['Email Money Transfer from Tamsin Okonkwo-Vale', 'E-transfer received'],
    ['EMT Ilse Marchetti', 'E-transfer'],
    ['Interac e-Transfer fee', 'E-transfer fee'],
    ['e-Transfer cancelled Dorian Vasquez-Lund', 'E-transfer returned'],
    ['etransfer Request Money Pell Hadley', 'E-transfer request'],
    ['WIRE TRANSFER FROM JOREN ABERNATHY', 'Transfer in'],
    ['MB-TRANSFER TO ACCT ****9876', 'Transfer out'],
    ['Customer Transfer Dr. MB-TRANSFER 0012345 TO SAVINGS', 'Transfer out (savings)'],
    ['Transfer from Chequing', 'Transfer in (chequing)'],
    ['PAYMENT TO ALEX NGUYEN-FAKE', 'Payment sent'],
    ['MONEY RECEIVED FROM Odile Brask', 'Payment received'],
  ])('%s → %s', (raw, out) => {
    expect(scrub(raw)).toBe(out);
  });

  it('uses the amount when the text has no direction', () => {
    expect(scrub('Interac e-Transfer ZORAN KOVALENKO', -5000)).toBe('E-transfer sent');
    expect(scrub('Interac e-Transfer ZORAN KOVALENKO', 5000)).toBe('E-transfer received');
  });

  it('counts the name that was removed, but not when there was none', () => {
    expect(scrubDetailed('Interac e-Transfer sent ZORAN KOVALENKO').removed).toEqual({ names: 1 });
    expect(scrubDetailed('Interac e-Transfer sent').removed).toEqual({});
    expect(scrubDetailed('Transfer to savings').removed).toEqual({});
  });

  it('a card payment "thank you" and a payment to a card stay as they are', () => {
    expect(scrub('PAYMENT FROM - THANK YOU')).toBe('Payment From - Thank You');
    expect(scrub('PAYMENT TO VISA')).toBe('Payment To Visa');
  });

  it('Interac debit purchases are merchants, not e-transfers', () => {
    expect(scrub('INTERAC PURCHASE - LOBLAWS')).toBe('Loblaws');
  });
});

describe('merchants are kept and tidied', () => {
  it.each([
    ['TIM HORTONS #1234', 'Tim Hortons'],
    ['TIM HORTONS #1234 TORONTO ON', 'Tim Hortons'],
    ['Point of Sale Purchase TIM HORTONS #0457 TORONTO ON', 'Tim Hortons'],
    ['POS PURCHASE SHOPPERS DRUG MART 1234', 'Shoppers Drug Mart'],
    ['Pre-authorized Debit ROGERS', 'Rogers'],
    ['NETFLIX.COM', 'Netflix.com'],
    ['A&W #123', 'A&W'],
    ['7-ELEVEN', '7-Eleven'],
    ['HMV', 'HMV'],
    ['Café Dépanneur', 'Café Dépanneur'],
    ['Tap Room Brewery', 'Tap Room Brewery'],
    ['PAYROLL DEPOSIT NORTHWIND TRADING', 'Payroll Deposit Northwind Trading'],
    ['LOBLAWS MISSISSAUGA ON CA', 'Loblaws'],
  ])('%s → %s', (raw, out) => expect(scrub(raw)).toBe(out));

  it('falls back when nothing safe is left', () => {
    expect(scrub('4520 1234 5678 9012')).toBe(FALLBACK_DESCRIPTION);
    expect(scrub('')).toBe(FALLBACK_DESCRIPTION);
    expect(scrub('Apt 4B 22 Elm Street')).toBe(FALLBACK_DESCRIPTION);
  });

  it('is stable when run twice', () => {
    for (const raw of ['TIM HORTONS #1234 TORONTO ON', 'Interac e-Transfer sent ZORAN KOVALENKO', 'Transfer from Chequing', 'VISA ****1234']) {
      const once = scrub(raw, -100);
      expect(scrub(once, -100)).toBe(once);
    }
  });
});

describe("the owner's own words", () => {
  const words = ['Zoë Ångström-Dubé', 'Fenwick'];

  it('removes them case-insensitively, with or without accents, also as possessives', () => {
    expect(scrub('PAYROLL ZOE ANGSTROM DUBE', 100, words)).toBe('Payroll');
    expect(scrub('zoë’s bakery', -100, words)).toBe('bakery');
    expect(scrub('Ångström Consulting', 100, words)).toBe('Consulting');
    expect(scrub('DUBÉ HARDWARE', -100, words)).toBe('Hardware');
    expect(scrub('FENWICK LANE CAFE', -100, words)).toBe('Lane Cafe');
    expect(scrubDetailed('PAYROLL ZOE DUBE', { ownerWords: words }).removed).toEqual({ 'your words': 1 });
  });

  it('only removes whole words', () => {
    expect(scrub('ZOEYS DUBEAU MARKET', -100, words)).toBe('Zoeys Dubeau Market');
  });

  it('word list: split on anything but letters, 2+ letters, cleaned for storage', () => {
    expect([...ownerWordSet(["Marie-Claire O'Brien", 'J'])]).toEqual(['marie', 'claire', 'obrien']);
    expect(cleanOwnerWords([' Zoë ', 'ZOE', '', '1234', 'Fenwick\u200b'])).toEqual(['Zoë', 'Fenwick']);
    expect(cleanOwnerWords(Array.from({ length: 80 }, (_, i) => `name${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`))).toHaveLength(50);
  });
});

describe('guards', () => {
  it('guardText removes 4+ digit runs, masks and emails; idempotent', () => {
    const g = guardText('Shop 1234 a@b.co ****9 ok 12');
    expect(g).toBe('Shop ok 12');
    expect(guardText(g)).toBe(g);
  });

  it('guardTyped keeps short numbers people type but drops card, account and phone numbers', () => {
    expect(guardTyped('rent 1500')).toBe('rent 1500');
    expect(guardTyped('card 4520 1234 5678 9012')).toBe('card');
    expect(guardTyped('call 416-555-0142')).toBe('call');
    expect(guardTyped('to me@example.org')).toBe('to');
    expect(guardTyped('gift for Zoë', ['zoe'])).toBe('gift for');
  });

  it('no markup or control characters survive', () => {
    const out = scrub('<img src=x onerror=alert(1)>\u202e\u0000 SHOP');
    expect(out).not.toMatch(/[<>\u202e\u0000]/);
  });

  it('long input is bounded', () => {
    expect(scrub('SHOP '.repeat(1000)).length).toBeLessThanOrEqual(80);
  });
});

describe('describeRemoved', () => {
  it('"card numbers, 3 names, balances"', () => {
    expect(describeRemoved({ 'card numbers': 2, names: 3 }, ['balances'])).toBe('card numbers, 3 names, balances');
    expect(describeRemoved({ names: 1 }, [])).toBe('1 name');
    expect(describeRemoved({}, [])).toBe('');
  });
});
