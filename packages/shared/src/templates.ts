import type { FileFormat } from './constants.js';

export interface DefaultItem { name: string; category: string; required?: boolean; multiple?: boolean; description?: string; formats?: FileFormat[] }
export interface DefaultTemplate { name: string; description: string; dueDays: number; sections: { name: string; items: DefaultItem[] }[] }

const i = (name: string, category: string, extra: Partial<DefaultItem> = {}): DefaultItem => ({ name, category, ...extra });
const many = { multiple: true };
const optional = { required: false };

/** Starting points only. They do not claim to cover the filing requirements of any jurisdiction. */
export const DEFAULT_TEMPLATES: DefaultTemplate[] = [
  { name: 'Monthly Bookkeeping', description: 'Everything needed to close the books for one month.', dueDays: 7, sections: [
    { name: 'Banking Documents', items: [i('Bank Statement', 'Banking', { description: 'All pages for every business account.' }), i('Credit Card Statement', 'Banking'), i('Loan Statement', 'Loans')] },
    { name: 'Business Transactions', items: [i('Sales Invoices', 'Sales', many), i('Purchase Invoices', 'Purchases', many), i('Expense Receipts', 'Expenses', many), i('Petty Cash Log', 'Expenses')] },
    { name: 'Payroll and Tax', items: [i('Payroll Report', 'Payroll'), i('Tax Payment Receipts', 'Tax', many), i('Sales Tax Summary', 'Tax'), i('New Contracts', 'Legal & Corporate', { ...optional, ...many })] },
  ] },
  { name: 'Quarterly Accounting', description: 'Quarter-end review and management reporting.', dueDays: 14, sections: [
    { name: 'Statements', items: [i('Quarterly Bank Statements', 'Banking', many), i('Credit Card Statements', 'Banking', many), i('Loan Statements', 'Loans', many)] },
    { name: 'Ledgers', items: [i('Accounts Receivable Aging', 'Sales'), i('Accounts Payable Aging', 'Purchases'), i('Inventory Count', 'Fixed Assets', optional)] },
    { name: 'Tax', items: [i('Quarterly Tax Payments', 'Tax'), i('Payroll Summary', 'Payroll')] },
  ] },
  { name: 'Annual Tax Return', description: 'Business annual tax return preparation.', dueDays: 30, sections: [
    { name: 'Financials', items: [i('Profit and Loss Statement', 'Tax'), i('Balance Sheet', 'Tax'), i('Trial Balance', 'Tax')] },
    { name: 'Supporting Records', items: [i('Bank Statements (full year)', 'Banking', many), i('Fixed Asset Register', 'Fixed Assets'), i('Prior Year Tax Return', 'Tax'), i('Charitable Donation Receipts', 'Expenses', { ...optional, ...many })] },
  ] },
  { name: 'Corporate Tax Filing', description: 'Supporting records for a corporate income tax filing.', dueDays: 30, sections: [
    { name: 'Corporate Records', items: [i('Certificate of Incorporation', 'Legal & Corporate'), i('Shareholder Register', 'Legal & Corporate'), i('Board Resolutions', 'Legal & Corporate', { ...optional, ...many })] },
    { name: 'Tax Computation', items: [i('Audited Financial Statements', 'Tax'), i('Tax Computation Workings', 'Tax'), i('Advance Tax Receipts', 'Tax', many), i('Depreciation Schedule', 'Fixed Assets')] },
  ] },
  { name: 'Personal Tax Return', description: 'Individual income tax return.', dueDays: 21, sections: [
    { name: 'Income', items: [i('Employment Income Statement', 'Tax', many), i('Investment Income Statements', 'Tax', many), i('Rental Income Records', 'Tax', optional)] },
    { name: 'Deductions', items: [i('Mortgage Interest Statement', 'Loans', optional), i('Medical Expense Receipts', 'Expenses', { ...optional, ...many }), i('Pension Contribution Statement', 'Tax')] },
    { name: 'Identity', items: [i('Government Photo ID', 'Identification')] },
  ] },
  { name: 'Payroll Processing', description: 'Inputs for one payroll run.', dueDays: 5, sections: [
    { name: 'Payroll Inputs', items: [i('Timesheets', 'Payroll', many), i('New Hire Forms', 'Payroll', { ...optional, ...many }), i('Leave Records', 'Payroll'), i('Bonus and Commission List', 'Payroll', optional), i('Expense Reimbursements', 'Expenses', many)] },
  ] },
  { name: 'VAT/GST Documentation', description: 'Records supporting a VAT or GST return.', dueDays: 10, sections: [
    { name: 'Sales and Purchases', items: [i('Sales Tax Invoices', 'Sales', many), i('Purchase Tax Invoices', 'Purchases', many), i('Credit and Debit Notes', 'Sales', { ...optional, ...many }), i('Import and Export Documents', 'Purchases', { ...optional, ...many })] },
    { name: 'Reconciliation', items: [i('Sales Register', 'Sales'), i('Purchase Register', 'Purchases'), i('Previous VAT/GST Return', 'Tax')] },
  ] },
  { name: 'New Client Onboarding', description: 'First documents to collect from a new client.', dueDays: 10, sections: [
    { name: 'Business Details', items: [i('Business Registration Certificate', 'Legal & Corporate'), i('Tax Registration Certificate', 'Tax'), i('Signed Engagement Letter', 'Legal & Corporate')] },
    { name: 'Identity and Banking', items: [i('Owner Photo ID', 'Identification'), i('Proof of Address', 'Identification'), i('Bank Account Confirmation', 'Banking')] },
    { name: 'History', items: [i('Prior Year Financial Statements', 'Tax'), i('Chart of Accounts Export', 'Other', { ...optional, formats: ['xlsx', 'csv'] })] },
  ] },
  { name: 'Financial Audit', description: 'Initial evidence list for an audit engagement.', dueDays: 21, sections: [
    { name: 'Financial Records', items: [i('General Ledger', 'Other', { formats: ['xlsx', 'csv', 'pdf'] }), i('Trial Balance', 'Other'), i('Bank Confirmations', 'Banking', many), i('Bank Reconciliations', 'Banking', many)] },
    { name: 'Evidence', items: [i('Sample Sales Invoices', 'Sales', many), i('Sample Purchase Invoices', 'Purchases', many), i('Fixed Asset Register', 'Fixed Assets'), i('Lease Agreements', 'Legal & Corporate', { ...optional, ...many })] },
    { name: 'Governance', items: [i('Board Minutes', 'Legal & Corporate', many), i('Internal Control Policies', 'Legal & Corporate')] },
  ] },
  { name: 'Year-End Accounting', description: 'Year-end close and adjustments.', dueDays: 21, sections: [
    { name: 'Closing Balances', items: [i('Year-End Bank Statements', 'Banking', many), i('Loan Balance Confirmations', 'Loans', many), i('Inventory Valuation', 'Fixed Assets', optional)] },
    { name: 'Adjustments', items: [i('Accrued Expenses List', 'Expenses'), i('Prepayments Schedule', 'Expenses'), i('Depreciation Schedule', 'Fixed Assets'), i('Outstanding Receivables', 'Sales'), i('Outstanding Payables', 'Purchases')] },
  ] },
];
