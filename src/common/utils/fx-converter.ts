
export interface FxRates {
  base: string;
  rates: Record<string, number>;
  timestamp: Date;
  expiresAt: Date;
}

const PLACEHOLDER_RATES: Record<string, number> = {
  NGN: 1, // Base currency
  USD: 0.00065, // ~1540 NGN = 1 USD
  GBP: 0.00051, // ~1960 NGN = 1 GBP
  EUR: 0.0006, // ~1670 NGN = 1 EUR
  GHS: 0.0081, // ~123 NGN = 1 GHS (Ghana Cedis)
  KES: 0.0884, // ~11 NGN = 1 KES (Kenya Shillings)
  ZAR: 0.0118, // ~85 NGN = 1 ZAR (South African Rand)
};

export interface ConversionResult {
  originalAmount: number;
  originalCurrency: string;
  convertedAmount: number;
  targetCurrency: string;
  rate: number;
  isEstimate: boolean; // True when using placeholder rates
  timestamp: Date;
}

export interface PriceDisplay {
  amount: number;
  currency: string;
  formatted: string;
  localEquivalent?: ConversionResult;
}

export class FxConverter {
  private rates: FxRates;
  private static instance: FxConverter | null = null;

  constructor() {
    const now = new Date();
    this.rates = {
      base: 'NGN',
      rates: { ...PLACEHOLDER_RATES },
      timestamp: now,
      expiresAt: new Date(now.getTime() + 3600000), // 1 hour TTL
    };
  }

  static getInstance(): FxConverter {
    if (!FxConverter.instance) {
      FxConverter.instance = new FxConverter();
    }
    return FxConverter.instance;
  }

  convert(
    amount: number,
    fromCurrency: string,
    toCurrency: string,
  ): ConversionResult {
    const from = fromCurrency.toUpperCase();
    const to = toCurrency.toUpperCase();

    if (from === to) {
      return {
        originalAmount: amount,
        originalCurrency: from,
        convertedAmount: amount,
        targetCurrency: to,
        rate: 1,
        isEstimate: false,
        timestamp: new Date(),
      };
    }

    const toNgnRate = 1 / (this.rates.rates[from] || 1);
    const fromNgnRate = this.rates.rates[to] || 1;
    const finalRate = toNgnRate * fromNgnRate;
    const convertedAmount = Math.round(amount * finalRate * 100) / 100;

    return {
      originalAmount: amount,
      originalCurrency: from,
      convertedAmount,
      targetCurrency: to,
      rate: finalRate,
      isEstimate: true, // Always true until live rates are integrated
      timestamp: this.rates.timestamp,
    };
  }

  convertFromNgn(amountNgn: number, toCurrency: string): ConversionResult {
    return this.convert(amountNgn, 'NGN', toCurrency);
  }

  convertToNgn(amount: number, fromCurrency: string): ConversionResult {
    return this.convert(amount, fromCurrency, 'NGN');
  }

  formatPrice(
    amount: number,
    currency: string,
    userCurrency?: string,
  ): PriceDisplay {
    const curr = currency.toUpperCase();
    let formatted: string;

    try {
      formatted = new Intl.NumberFormat('en-NG', {
        style: 'currency',
        currency: curr,
        maximumFractionDigits: curr === 'NGN' ? 0 : 2,
      }).format(amount);
    } catch {
      formatted = `${curr} ${amount.toLocaleString()}`;
    }

    const result: PriceDisplay = {
      amount,
      currency: curr,
      formatted,
    };

    if (userCurrency && userCurrency.toUpperCase() !== curr) {
      result.localEquivalent = this.convert(amount, curr, userCurrency);
    }

    return result;
  }

  formatPriceRange(
    minPrice: number | null,
    maxPrice: number | null,
    currency: string,
    userCurrency?: string,
  ): { formatted: string; localEquivalent?: string } {
    const curr = currency.toUpperCase();

    if (!minPrice && !maxPrice) {
      return { formatted: 'Price not set' };
    }

    const formatSingle = (val: number) => {
      try {
        return new Intl.NumberFormat('en-NG', {
          style: 'currency',
          currency: curr,
          maximumFractionDigits: curr === 'NGN' ? 0 : 2,
        }).format(val);
      } catch {
        return `${curr} ${val.toLocaleString()}`;
      }
    };

    let formatted: string;
    if (minPrice && maxPrice && minPrice !== maxPrice) {
      formatted = `${formatSingle(minPrice)} - ${formatSingle(maxPrice)}`;
    } else {
      formatted = formatSingle(minPrice || maxPrice || 0);
    }

    const result: { formatted: string; localEquivalent?: string } = {
      formatted,
    };

    if (userCurrency && userCurrency.toUpperCase() !== curr) {
      const minConverted = minPrice
        ? this.convert(minPrice, curr, userCurrency).convertedAmount
        : null;
      const maxConverted = maxPrice
        ? this.convert(maxPrice, curr, userCurrency).convertedAmount
        : null;

      const formatLocal = (val: number) => {
        const uc = userCurrency.toUpperCase();
        try {
          return new Intl.NumberFormat('en-NG', {
            style: 'currency',
            currency: uc,
            maximumFractionDigits: uc === 'NGN' ? 0 : 2,
          }).format(val);
        } catch {
          return `${uc} ${val.toLocaleString()}`;
        }
      };

      if (minConverted && maxConverted && minConverted !== maxConverted) {
        result.localEquivalent = `≈ ${formatLocal(minConverted)} - ${formatLocal(maxConverted)}`;
      } else {
        result.localEquivalent = `≈ ${formatLocal(minConverted || maxConverted || 0)}`;
      }
    }

    return result;
  }

  getRates(): FxRates {
    return { ...this.rates };
  }

  needsRefresh(): boolean {
    return new Date() > this.rates.expiresAt;
  }

  async refreshRates(): Promise<void> {

    console.log(
      '[FxConverter] Rate refresh not yet implemented - using placeholder rates',
    );
    this.rates.timestamp = new Date();
    this.rates.expiresAt = new Date(Date.now() + 3600000);
  }
}

export const getFxConverter = () => FxConverter.getInstance();

export const SUPPORTED_CURRENCIES = Object.keys(PLACEHOLDER_RATES);

export default FxConverter;
