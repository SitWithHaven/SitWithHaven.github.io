# Haven 2.0 — Retained Property Financial Archive

**Status:** Product requirement captured; implementation not yet complete  
**Branch:** `feature/haven-2-0`  
**Origin:** Product requirement raised during Haven 2.0 planning

## Objective

A property being sold, retired, removed from a client's active portfolio, or marked for deletion must not cause the company to lose its historical financial records. Operational visibility and financial-record retention are separate concerns.

The archive must support internal company retrieval and a controlled client-request process. A client must not be able to browse the company's internal archive directly or self-approve access.

## Required behavior

1. **Property lifecycle:** Support clear states such as Active, Sold, Archived/Retired, and (where appropriate) Pending Closure. A sale or retirement removes the property from active operating views without destroying its historical records.
2. **Non-destructive removal:** "Delete" in ordinary client/property workflows must mean soft-delete/retire. Permanent physical deletion of a property or its financial history is not an ordinary UI action.
3. **Financial history retention:** Preserve historical charges, invoices, payments, allocations, balances, receipts, expenses, adjustments/reversals, and the relevant property/unit/resident/lease references and audit events. Preserve the data needed to explain historical totals and reconstruct reports.
4. **Company-only archive:** Provide a separate internal company archive view. Access must be granted only to specifically authorized company personnel and enforced by PostgreSQL RLS and trusted server-side functions—not only hidden buttons or browser-side role checks.
5. **Client request workflow:** Provide an authenticated client request form for historical property records. The request should identify the property, requesting client, requested period, record types, purpose, and preferred delivery method. The client sees request status, not the internal archive itself.
6. **Company review and release:** Authorized company staff verify the requester and authority, review the requested scope, approve or deny the request, and release only the permitted records. Require a reason for approval/denial and record what was released.
7. **Audit trail:** Record request creation, status changes, reviewer/approver identity, timestamps, access events, exports, and delivery/release details. Audit records must not be editable by ordinary clients.
8. **Retention policy:** Do not automatically purge archived financial records. Retention duration, legal holds, and any eventual disposal must follow the company's approved retention policy and applicable legal requirements. A sale or client-facing removal is not itself a disposal instruction.
9. **Data integrity:** Posted financial history should be immutable; corrections should use traceable adjustments or reversals rather than overwriting or deleting original entries.
10. **Portfolio separation:** Archived/sold properties should be excluded from active operational metrics by default, while authorized internal historical reports must still be able to include them.

## Suggested data model

- Property lifecycle metadata: status, sold/retired date, reason, archived timestamp, actor, and restoration/closure history.
- Financial archive references: property and organization IDs, original record IDs, record type, effective date, currency/amount, and integrity metadata. Prefer preserving normalized source records and relationships over copying totals into a disconnected archive.
- Access request: requester/client, property, requested scope and period, purpose, status, submitted timestamp, reviewer, decision, decision reason, and completion timestamp.
- Release record: approved request, exact record/document scope, approver, delivery channel, delivery timestamp, and recipient.
- Append-only audit events for access, decisions, and release activity.

## Security and implementation constraints

- Organization and property isolation must be enforced in the database and trusted backend.
- Internal archive reads and release actions must run through trusted server-side operations with least-privilege authorization.
- Never expose service-role credentials or unrestricted archive queries in browser code.
- Verify the requester is entitled to request the records for the relevant property and period.
- Apply least-privilege access, MFA where available, secure document delivery, and auditable exports before production use.
- Do not use client-side permission checks as the security boundary.
- Build migration and reconciliation checks before changing the existing workspace/financial storage model.

## Acceptance criteria

- Archiving or marking a property Sold does not remove its financial records or historical links.
- The property disappears from active operational views by default but remains retrievable in the internal archive for authorized company users.
- A client can submit a request but cannot open internal archive records or approve their own request.
- An authorized company user can approve/deny a request, record a reason, and release a scoped set of records.
- Every request, decision, archive access, and release is auditable.
- Financial totals and relationships reconcile before and after archival.
- Tests prove a client from one organization cannot retrieve another organization's archived records.
- No permanent deletion or production data migration occurs without an approved retention policy, tested backup/rollback, and explicit release approval.

## Current implementation status

The current feature branch has only the first, limited layer of this behavior:

- Property profiles can be toggled between Active and Inactive using the existing Archive/Restore control.
- Units have a reversible Archive/Restore workflow with a required reason; occupied units must first be moved out.
- Unit and property archive actions currently operate in the browser-side workspace model.

The following are **not implemented yet**:

- A dedicated company-only financial archive screen or server-enforced archive permissions.
- A client-facing historical-record request form and company approval queue.
- Secure server-side record retrieval, scoped release, document delivery, and append-only access auditing.
- A normalized financial ledger/archive with database-enforced immutability and retention controls.

The repository audit identifies the current whole-workspace JSONB storage and client-side role checks as prototype limitations. This requirement therefore depends on the backend, database/RLS, and trusted-function work planned for later phases. Until those controls are implemented and tested, the existing UI must not be represented as a secure production archive.

## Safety boundary

All work remains on `feature/haven-2-0`. Do not merge to `main`, deploy, alter live Supabase data, or permanently delete records without the user's explicit approval.
