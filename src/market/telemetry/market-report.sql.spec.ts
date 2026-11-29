import {
  MarketReportRow,
  marketReportSql,
  renderMarketReport,
} from './market-report.sql';

const row: MarketReportRow = {
  exposures: 480,
  sections: 6,
  productsExposed: 120,
  eligibleProducts: 400,
  top8Brands: 5.25,
  brandGini: 0.42,
  hides: 3,
  tasteProfiles: 0,
  regionalStates: 0,
};

describe('Market discovery report block', () => {
  it('reports coverage, diversity and hides without identifiers', () => {
    const text = renderMarketReport(row).join('\n');
    expect(text).toContain('Sections shown: 6 (480 product placements)');
    expect(text).toContain('Catalogue coverage: 30% of 400 eligible products');
    expect(text).toContain('average per section): 5.3');
    expect(text).toContain('Brand concentration (Gini): 0.42');
    expect(text).not.toContain('⚠️');
    expect(text).toContain('Hides and "not interested": 3');
  });

  it('flags a brand concentration above the 0.8 guardrail', () => {
    expect(
      renderMarketReport({ ...row, brandGini: 0.86 }).join('\n'),
    ).toContain('0.86 ⚠️ above the 0.8 guardrail');
  });

  it('says unavailable, not zero, when the block cannot be read', () => {
    expect(renderMarketReport(null)).toEqual([
      '🧭 Market discovery',
      '• Metrics unavailable',
    ]);
    const empty = renderMarketReport({
      ...row,
      exposures: 0,
      sections: 0,
      productsExposed: 0,
      eligibleProducts: 0,
      top8Brands: null,
      brandGini: null,
    }).join('\n');
    expect(empty).toContain('Catalogue coverage: n/a');
    expect(empty).toContain('Brand concentration (Gini): n/a');
  });

  it('binds the window as parameters', () => {
    const sql = marketReportSql(
      new Date('2026-11-28T06:00:00.000Z'),
      new Date('2026-11-28T18:00:00.000Z'),
    );
    expect(sql.values).toEqual(
      expect.arrayContaining([
        '2026-11-28T06:00:00.000Z',
        '2026-11-28T18:00:00.000Z',
      ]),
    );
    expect(sql.sql).not.toMatch(/2026-11-28/);
  });
});
