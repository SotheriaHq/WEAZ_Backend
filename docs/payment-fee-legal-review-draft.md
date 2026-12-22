# Payment-processing fee wording — proposed for legal review, not effective terms

This draft does not change accepted terms, legal versions, production legal notices, or the customer's historic refund rights. It supports the confirmed business decision that the payer bears the payment provider's charge. Existing merchant dashboard charges are separate from ARU commission and brand fees.

## Proposed user-facing clause

**Payment processing fees.** Before authorization, ARU identifies the order total separately from an applicable payment processing fee. The payer bears the provider's processing fee where disclosed and accepted. The estimated fee can vary by payment channel, card, currency and provider tariff. For standard local Nigerian transactions, the currently published rate is 1.5% plus ₦100, capped at ₦2,000; the ₦100 is waived for transactions below ₦2,500. The provider confirms the final payable amount during the secure authorization step. International or alternative payment methods may have different rates. ARU does not add the same fee a second time.

The processing fee does not increase product price, store shipping, brand earnings, order escrow, or ARU platform commission. A confirmed payment receipt separates the order total, actual processing fee and actual amount paid. ARU does not describe unresolved or discrepant payments as paid.

**Refunds and cancellation.** The payment processing fee is distinct from the price of goods or services. The applicable refund or cancellation quote discloses the amount refundable and any permitted deductions, including any processing-fee treatment, before confirmation. Fees retained by a payment provider do not alone establish the payer's liability for a refund deduction. The applicable accepted order policy and statutory consumer remedies govern; no mandatory consumer remedy is waived, and ARU does not retroactively alter accepted order terms. Existing paid orders retain their recorded terms and charges.

## Version and release plan

- Correct the contradictory fee sentence in Web canonical `docs/legal/user-facing/07_PAYMENT_BILLING_SUBSCRIPTION_POLICY.md`, §7.2, and review overlapping buyer marketplace/terms/brand terms wording (avoid repeating tariffs where not necessary).
- Backend `src/legal/legal.constants.ts` and Web `scripts/sync-legal-docs.cjs` currently share a global `2026.11.28-v1.8` legal version. Introduce a deliberate payment-policy-specific version or coordinate a reviewed global-version update; never silently edit previously accepted content under the same version. Keep user acceptance history readable and immutable.
- Generate Web and Native legal documents from the same reviewed source/version; ensure the backend's current-version API and legal acceptance validation match Web and Native. Verify generated hashes/fixtures, no stale offline legal text, and no unrelated re-consent caused just by a financial disclosure fix.
- Review material-change notice requirements and mandatory consumer protections with appropriate legal authority, confirm effective date and refund treatment before publishing or enabling a new consent gate. Do not change the terms' stated refund promises or current orders as part of the UI/source patch.
- Checkout disclosure and verified receipts can be tested on SIT without publishing a new legal version. Existing fee mode must not be enabled for direct/recurring authorization until the exact amount and recurring agreement disclosure are supported and reviewed.
- Verify standard and custom mixed checkout, Nigerian/local and unsupported channels, fee waiver/cap, declined or interrupted payment, exact gross/net/fee proof, receipts, cancel/refund quotes, bank-credit progress, pre-existing agreement versions, and native parity.

Sources for the rate and fee-bearer setting: https://paystack.com/pricing and https://support.paystack.com/en/articles/2130306. These are provider commercial terms, not a legal determination of permissible buyer charges or deductions.
