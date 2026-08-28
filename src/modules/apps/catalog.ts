/**
 * Server-owned application catalog (§18, plan 14) — single source of truth for
 * the 6 installable apps. The frontend `lib/applications.ts` copy becomes a
 * fetch of `GET /apps/catalog`. DDL is generated from these `TableDef`/
 * `ColumnDef` shapes per dialect (see ddl.ts).
 *
 * The registry is a mutable export (like the deploy driver registry) so tests
 * can bump an app's `version`/`tables` to exercise the upgrade diff path.
 */

export type ColumnType =
  | 'uuid'
  | 'text'
  | 'varchar'
  | 'integer'
  | 'bigint'
  | 'serial'
  | 'boolean'
  | 'timestamp'
  | 'date'
  | 'numeric'
  | 'json'

/** `now` → dialect current-timestamp; `uuid` → dialect uuid generator; else a literal. */
export type ColumnDefault = 'now' | 'uuid' | { literal: string | number | boolean }

export interface ColumnDef {
  name: string
  type: ColumnType
  /** varchar length */
  length?: number
  /** numeric precision/scale */
  precision?: number
  scale?: number
  nullable?: boolean // default false
  primaryKey?: boolean
  unique?: boolean
  default?: ColumnDefault
  /** FK to another table in the same app (column defaults to that table's single-column PK) */
  references?: { table: string; column?: string }
}

export interface IndexDef {
  columns: string[]
  unique?: boolean
}

export interface TableDef {
  name: string
  columns: ColumnDef[]
  indexes?: IndexDef[]
}

export type EndpointMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface AppEndpointParam {
  name: string
  /** `body` reads a JSON field of the request body (write endpoints); `path`/`query` read the URL. */
  in: 'query' | 'path' | 'body'
  type?: 'string' | 'number' | 'boolean'
  required?: boolean
}

/**
 * A ready-to-serve API endpoint bundled with the app. On install these become
 * `deployed_endpoints` rows served at `/x/<schema>/<path>` (see apps/endpoints.ts).
 * SQL uses the `{{schema}}` placeholder (replaced with the install's real,
 * dialect-quoted schema) and `:param` bindings. `read` runs a single SELECT;
 * `write` runs `statements` in one transaction (CRUD + business logic).
 */
export interface AppEndpointDef {
  method: EndpointMethod
  /** path relative to the app root, e.g. `accounts/:id` — served at `/x/<schema>/accounts/:id` */
  path: string
  summary: string
  mode: 'read' | 'write'
  query?: string
  statements?: string[]
  params?: AppEndpointParam[]
}

export interface AppDef {
  id: string
  name: string
  description: string
  category: string
  version: number
  tables: TableDef[]
  endpoints: AppEndpointDef[]
}

// ---- column helpers -----------------------------------------------------------------

const pk = (): ColumnDef => ({ name: 'id', type: 'uuid', primaryKey: true, default: 'uuid' })
const created = (): ColumnDef => ({ name: 'created_at', type: 'timestamp', nullable: false, default: 'now' })
const fk = (name: string, table: string, opts: Partial<ColumnDef> = {}): ColumnDef => ({
  name,
  type: 'uuid',
  references: { table },
  ...opts,
})

// ---- endpoint helpers ---------------------------------------------------------------
// Generate the uniform CRUD an installed app exposes over a table; apps append
// custom business-logic endpoints (e.g. core-banking's ledger posting) alongside.

interface Field {
  name: string
  type?: 'string' | 'number' | 'boolean'
  required?: boolean
}

/** GET /<table> — list rows, newest first when the table has a sort column. */
const listEp = (table: string, orderBy?: string): AppEndpointDef => ({
  method: 'GET',
  path: table,
  summary: `List ${table}`,
  mode: 'read',
  query: `SELECT * FROM {{schema}}.${table}${orderBy ? ` ORDER BY ${orderBy} DESC` : ''}`,
})

/** GET /<table>/:id — fetch one row by primary key. */
const getEp = (table: string): AppEndpointDef => ({
  method: 'GET',
  path: `${table}/:id`,
  summary: `Get a ${table} row by id`,
  mode: 'read',
  query: `SELECT * FROM {{schema}}.${table} WHERE id = :id`,
  params: [{ name: 'id', in: 'path', required: true }],
})

/** POST /<table> — insert a row from the JSON body, returning the created row. */
const createEp = (table: string, fields: Field[]): AppEndpointDef => {
  const cols = fields.map((f) => f.name).join(', ')
  const vals = fields.map((f) => `:${f.name}`).join(', ')
  return {
    method: 'POST',
    path: table,
    summary: `Create a ${table} row`,
    mode: 'write',
    statements: [`INSERT INTO {{schema}}.${table} (${cols}) VALUES (${vals}) RETURNING *`],
    params: fields.map((f) => ({ name: f.name, in: 'body', type: f.type ?? 'string', required: f.required ?? true })),
  }
}

// ---- the six apps -------------------------------------------------------------------

const coreBanking: AppDef = {
  id: 'core-banking',
  name: 'Core Banking',
  description: 'Customers, accounts, transactions and ledger for a retail bank.',
  category: 'finance',
  version: 1,
  tables: [
    {
      name: 'customers',
      columns: [
        pk(),
        { name: 'full_name', type: 'varchar', length: 200 },
        { name: 'email', type: 'varchar', length: 320, unique: true },
        { name: 'kyc_status', type: 'varchar', length: 32, default: { literal: 'pending' } },
        created(),
      ],
    },
    {
      name: 'accounts',
      columns: [
        pk(),
        fk('customer_id', 'customers'),
        { name: 'account_number', type: 'varchar', length: 34, unique: true },
        { name: 'currency', type: 'varchar', length: 3, default: { literal: 'USD' } },
        { name: 'balance', type: 'numeric', precision: 20, scale: 2, default: { literal: 0 } },
        { name: 'status', type: 'varchar', length: 16, default: { literal: 'active' } },
        created(),
      ],
      indexes: [{ columns: ['customer_id'] }],
    },
    {
      name: 'transactions',
      columns: [
        pk(),
        fk('account_id', 'accounts'),
        { name: 'amount', type: 'numeric', precision: 20, scale: 2 },
        { name: 'direction', type: 'varchar', length: 6 },
        { name: 'description', type: 'text', nullable: true },
        { name: 'posted_at', type: 'timestamp', default: 'now' },
      ],
      indexes: [{ columns: ['account_id'] }],
    },
  ],
  endpoints: [
    listEp('customers', 'created_at'),
    getEp('customers'),
    createEp('customers', [{ name: 'full_name' }, { name: 'email' }]),
    listEp('accounts', 'created_at'),
    getEp('accounts'),
    // open an account for a customer — currency/balance default in the schema
    {
      method: 'POST',
      path: 'accounts',
      summary: 'Open an account for a customer',
      mode: 'write',
      statements: [
        `INSERT INTO {{schema}}.accounts (customer_id, account_number, currency)
         VALUES (:customer_id, :account_number, COALESCE(:currency, 'USD')) RETURNING *`,
      ],
      params: [
        { name: 'customer_id', in: 'body', required: true },
        { name: 'account_number', in: 'body', required: true },
        { name: 'currency', in: 'body', required: false },
      ],
    },
    {
      method: 'GET',
      path: 'accounts/:id/transactions',
      summary: 'List an account’s transactions',
      mode: 'read',
      query: `SELECT * FROM {{schema}}.transactions WHERE account_id = :id ORDER BY posted_at DESC`,
      params: [{ name: 'id', in: 'path', required: true }],
    },
    // post a transaction AND move the ledger balance atomically (business logic)
    {
      method: 'POST',
      path: 'transactions',
      summary: 'Post a transaction and update the account balance (credit/debit)',
      mode: 'write',
      statements: [
        // sign the amount by direction; CAST keeps the bound param typed on both dialects
        `UPDATE {{schema}}.accounts
           SET balance = balance + CAST(:amount AS DECIMAL) * (CASE WHEN :direction = 'credit' THEN 1 ELSE -1 END)
         WHERE id = :account_id`,
        `INSERT INTO {{schema}}.transactions (account_id, amount, direction, description)
         VALUES (:account_id, :amount, :direction, :description) RETURNING *`,
      ],
      params: [
        { name: 'account_id', in: 'body', required: true },
        { name: 'amount', in: 'body', type: 'number', required: true },
        { name: 'direction', in: 'body', required: true },
        { name: 'description', in: 'body', required: false },
      ],
    },
  ],
}

const crm: AppDef = {
  id: 'crm',
  name: 'CRM',
  description: 'Contacts, companies, deals and activities for a sales pipeline.',
  category: 'sales',
  version: 1,
  tables: [
    {
      name: 'companies',
      columns: [
        pk(),
        { name: 'name', type: 'varchar', length: 200 },
        { name: 'domain', type: 'varchar', length: 255, nullable: true },
        { name: 'industry', type: 'varchar', length: 100, nullable: true },
        created(),
      ],
    },
    {
      name: 'contacts',
      columns: [
        pk(),
        fk('company_id', 'companies', { nullable: true }),
        { name: 'first_name', type: 'varchar', length: 100 },
        { name: 'last_name', type: 'varchar', length: 100 },
        { name: 'email', type: 'varchar', length: 320, unique: true },
        { name: 'phone', type: 'varchar', length: 40, nullable: true },
        created(),
      ],
      indexes: [{ columns: ['company_id'] }],
    },
    {
      name: 'deals',
      columns: [
        pk(),
        fk('company_id', 'companies', { nullable: true }),
        fk('contact_id', 'contacts', { nullable: true }),
        { name: 'title', type: 'varchar', length: 200 },
        { name: 'stage', type: 'varchar', length: 40, default: { literal: 'lead' } },
        { name: 'amount', type: 'numeric', precision: 18, scale: 2, default: { literal: 0 } },
        { name: 'close_date', type: 'date', nullable: true },
        created(),
      ],
      indexes: [{ columns: ['stage'] }],
    },
    {
      name: 'activities',
      columns: [
        pk(),
        fk('deal_id', 'deals', { nullable: true }),
        fk('contact_id', 'contacts', { nullable: true }),
        { name: 'type', type: 'varchar', length: 40 },
        { name: 'notes', type: 'text', nullable: true },
        { name: 'occurred_at', type: 'timestamp', default: 'now' },
      ],
      indexes: [{ columns: ['deal_id'] }],
    },
  ],
  endpoints: [
    listEp('companies', 'created_at'),
    getEp('companies'),
    createEp('companies', [{ name: 'name' }, { name: 'domain', required: false }, { name: 'industry', required: false }]),
    listEp('contacts', 'created_at'),
    getEp('contacts'),
    createEp('contacts', [
      { name: 'first_name' },
      { name: 'last_name' },
      { name: 'email' },
      { name: 'company_id', required: false },
    ]),
    listEp('deals', 'created_at'),
    getEp('deals'),
    createEp('deals', [{ name: 'title' }, { name: 'company_id', required: false }, { name: 'contact_id', required: false }]),
    listEp('activities', 'occurred_at'),
  ],
}

const inventory: AppDef = {
  id: 'inventory',
  name: 'Inventory',
  description: 'Products, warehouses and stock movements.',
  category: 'operations',
  version: 1,
  tables: [
    {
      name: 'products',
      columns: [
        pk(),
        { name: 'sku', type: 'varchar', length: 64, unique: true },
        { name: 'name', type: 'varchar', length: 200 },
        { name: 'unit_price', type: 'numeric', precision: 18, scale: 2, default: { literal: 0 } },
        created(),
      ],
    },
    {
      name: 'warehouses',
      columns: [
        pk(),
        { name: 'code', type: 'varchar', length: 32, unique: true },
        { name: 'name', type: 'varchar', length: 200 },
        { name: 'location', type: 'varchar', length: 255, nullable: true },
        created(),
      ],
    },
    {
      name: 'stock_levels',
      columns: [
        pk(),
        fk('product_id', 'products'),
        fk('warehouse_id', 'warehouses'),
        { name: 'quantity', type: 'integer', default: { literal: 0 } },
        { name: 'updated_at', type: 'timestamp', default: 'now' },
      ],
      indexes: [{ columns: ['product_id', 'warehouse_id'], unique: true }],
    },
    {
      name: 'stock_movements',
      columns: [
        pk(),
        fk('product_id', 'products'),
        fk('warehouse_id', 'warehouses'),
        { name: 'delta', type: 'integer' },
        { name: 'reason', type: 'varchar', length: 60 },
        { name: 'occurred_at', type: 'timestamp', default: 'now' },
      ],
      indexes: [{ columns: ['product_id'] }],
    },
  ],
  endpoints: [
    listEp('products', 'created_at'),
    getEp('products'),
    createEp('products', [{ name: 'sku' }, { name: 'name' }, { name: 'unit_price', type: 'number', required: false }]),
    listEp('warehouses', 'created_at'),
    createEp('warehouses', [{ name: 'code' }, { name: 'name' }, { name: 'location', required: false }]),
    listEp('stock_levels', 'updated_at'),
    // record a stock movement AND adjust the running stock level atomically
    {
      method: 'POST',
      path: 'stock_movements',
      summary: 'Record a stock movement and adjust the stock level',
      mode: 'write',
      statements: [
        `UPDATE {{schema}}.stock_levels SET quantity = quantity + :delta
         WHERE product_id = :product_id AND warehouse_id = :warehouse_id`,
        `INSERT INTO {{schema}}.stock_movements (product_id, warehouse_id, delta, reason)
         VALUES (:product_id, :warehouse_id, :delta, :reason) RETURNING *`,
      ],
      params: [
        { name: 'product_id', in: 'body', required: true },
        { name: 'warehouse_id', in: 'body', required: true },
        { name: 'delta', in: 'body', type: 'number', required: true },
        { name: 'reason', in: 'body', required: true },
      ],
    },
  ],
}

const hrPayroll: AppDef = {
  id: 'hr-payroll',
  name: 'HR & Payroll',
  description: 'Departments, employees and payroll runs.',
  category: 'hr',
  version: 1,
  tables: [
    {
      name: 'departments',
      columns: [pk(), { name: 'name', type: 'varchar', length: 120, unique: true }, created()],
    },
    {
      name: 'employees',
      columns: [
        pk(),
        fk('department_id', 'departments', { nullable: true }),
        { name: 'full_name', type: 'varchar', length: 200 },
        { name: 'email', type: 'varchar', length: 320, unique: true },
        { name: 'title', type: 'varchar', length: 120, nullable: true },
        { name: 'base_salary', type: 'numeric', precision: 18, scale: 2, default: { literal: 0 } },
        { name: 'hired_on', type: 'date', nullable: true },
        created(),
      ],
      indexes: [{ columns: ['department_id'] }],
    },
    {
      name: 'payroll_runs',
      columns: [
        pk(),
        fk('employee_id', 'employees'),
        { name: 'period', type: 'varchar', length: 7 },
        { name: 'gross', type: 'numeric', precision: 18, scale: 2 },
        { name: 'net', type: 'numeric', precision: 18, scale: 2 },
        { name: 'paid_at', type: 'timestamp', nullable: true },
      ],
      indexes: [{ columns: ['employee_id', 'period'], unique: true }],
    },
  ],
  endpoints: [
    listEp('departments', 'created_at'),
    createEp('departments', [{ name: 'name' }]),
    listEp('employees', 'created_at'),
    getEp('employees'),
    createEp('employees', [
      { name: 'full_name' },
      { name: 'email' },
      { name: 'department_id', required: false },
      { name: 'title', required: false },
      { name: 'base_salary', type: 'number', required: false },
    ]),
    listEp('payroll_runs', 'paid_at'),
    createEp('payroll_runs', [
      { name: 'employee_id' },
      { name: 'period' },
      { name: 'gross', type: 'number' },
      { name: 'net', type: 'number' },
    ]),
  ],
}

const ecommerce: AppDef = {
  id: 'ecommerce',
  name: 'E-commerce',
  description: 'Storefront customers, catalog, orders and line items.',
  category: 'sales',
  version: 1,
  tables: [
    {
      name: 'customers',
      columns: [
        pk(),
        { name: 'email', type: 'varchar', length: 320, unique: true },
        { name: 'name', type: 'varchar', length: 200 },
        created(),
      ],
    },
    {
      name: 'products',
      columns: [
        pk(),
        { name: 'sku', type: 'varchar', length: 64, unique: true },
        { name: 'title', type: 'varchar', length: 200 },
        { name: 'price', type: 'numeric', precision: 18, scale: 2, default: { literal: 0 } },
        { name: 'stock', type: 'integer', default: { literal: 0 } },
        created(),
      ],
    },
    {
      name: 'orders',
      columns: [
        pk(),
        fk('customer_id', 'customers'),
        { name: 'status', type: 'varchar', length: 24, default: { literal: 'pending' } },
        { name: 'total', type: 'numeric', precision: 18, scale: 2, default: { literal: 0 } },
        { name: 'placed_at', type: 'timestamp', default: 'now' },
      ],
      indexes: [{ columns: ['customer_id'] }],
    },
    {
      name: 'order_items',
      columns: [
        pk(),
        fk('order_id', 'orders'),
        fk('product_id', 'products'),
        { name: 'quantity', type: 'integer', default: { literal: 1 } },
        { name: 'unit_price', type: 'numeric', precision: 18, scale: 2 },
      ],
      indexes: [{ columns: ['order_id'] }],
    },
  ],
  endpoints: [
    listEp('customers', 'created_at'),
    createEp('customers', [{ name: 'email' }, { name: 'name' }]),
    listEp('products', 'created_at'),
    getEp('products'),
    createEp('products', [
      { name: 'sku' },
      { name: 'title' },
      { name: 'price', type: 'number', required: false },
      { name: 'stock', type: 'number', required: false },
    ]),
    listEp('orders', 'placed_at'),
    getEp('orders'),
    createEp('orders', [{ name: 'customer_id' }]),
    listEp('order_items'),
    // add a line item: insert it, draw down stock, and bump the order total atomically
    {
      method: 'POST',
      path: 'order_items',
      summary: 'Add a line item, decrement stock and update the order total',
      mode: 'write',
      statements: [
        `UPDATE {{schema}}.products SET stock = stock - :quantity WHERE id = :product_id`,
        `UPDATE {{schema}}.orders SET total = total + (:quantity * :unit_price) WHERE id = :order_id`,
        `INSERT INTO {{schema}}.order_items (order_id, product_id, quantity, unit_price)
         VALUES (:order_id, :product_id, :quantity, :unit_price) RETURNING *`,
      ],
      params: [
        { name: 'order_id', in: 'body', required: true },
        { name: 'product_id', in: 'body', required: true },
        { name: 'quantity', in: 'body', type: 'number', required: true },
        { name: 'unit_price', in: 'body', type: 'number', required: true },
      ],
    },
  ],
}

const helpdesk: AppDef = {
  id: 'helpdesk',
  name: 'Helpdesk',
  description: 'Support tickets, comments and agents.',
  category: 'support',
  version: 1,
  tables: [
    {
      name: 'agents',
      columns: [
        pk(),
        { name: 'name', type: 'varchar', length: 200 },
        { name: 'email', type: 'varchar', length: 320, unique: true },
        created(),
      ],
    },
    {
      name: 'tickets',
      columns: [
        pk(),
        fk('assignee_id', 'agents', { nullable: true }),
        { name: 'subject', type: 'varchar', length: 300 },
        { name: 'body', type: 'text', nullable: true },
        { name: 'priority', type: 'varchar', length: 16, default: { literal: 'normal' } },
        { name: 'status', type: 'varchar', length: 16, default: { literal: 'open' } },
        created(),
      ],
      indexes: [{ columns: ['status'] }, { columns: ['assignee_id'] }],
    },
    {
      name: 'ticket_comments',
      columns: [
        pk(),
        fk('ticket_id', 'tickets'),
        fk('agent_id', 'agents', { nullable: true }),
        { name: 'body', type: 'text' },
        { name: 'created_at', type: 'timestamp', default: 'now' },
      ],
      indexes: [{ columns: ['ticket_id'] }],
    },
  ],
  endpoints: [
    listEp('agents', 'created_at'),
    createEp('agents', [{ name: 'name' }, { name: 'email' }]),
    listEp('tickets', 'created_at'),
    getEp('tickets'),
    createEp('tickets', [{ name: 'subject' }, { name: 'body', required: false }, { name: 'assignee_id', required: false }]),
    listEp('ticket_comments'),
    createEp('ticket_comments', [{ name: 'ticket_id' }, { name: 'body' }, { name: 'agent_id', required: false }]),
    // close a ticket (status transition)
    {
      method: 'POST',
      path: 'tickets/:id/close',
      summary: 'Close a ticket',
      mode: 'write',
      statements: [`UPDATE {{schema}}.tickets SET status = 'closed' WHERE id = :id RETURNING *`],
      params: [{ name: 'id', in: 'path', required: true }],
    },
  ],
}

/** Mutable so tests can override versions/tables to drive the upgrade diff path. */
export const APP_CATALOG: Record<string, AppDef> = {
  'core-banking': coreBanking,
  crm,
  inventory,
  'hr-payroll': hrPayroll,
  ecommerce,
  helpdesk,
}

export function getApp(appId: string): AppDef | null {
  return APP_CATALOG[appId] ?? null
}

export function listApps(): AppDef[] {
  return Object.values(APP_CATALOG)
}
