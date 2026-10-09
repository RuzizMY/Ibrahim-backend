import { randomBytes } from 'node:crypto'
import { z } from 'zod'
import { errors } from '../../lib/errors.js'

/**
 * Container stacks — software somebody else wrote, installed as a docker compose
 * bundle on a host that has Docker and nothing else.
 *
 * The schema apps in `catalog.ts` create tables in a database the workspace
 * already has. These create the SERVICE: a Debezium that needs a Kafka beside
 * it, a Postgres, a Redis. `fineract-deploy.ts` proved the shape for one
 * product — generate a compose file, run it through the fleet agent's
 * `run-script`, hand the same files to anyone who would rather paste them — and
 * this is that shape with the product taken out of it.
 *
 * A stack is DATA plus one function. Options are declared once and are at the
 * same time the request schema, the form the UI draws and the `.env` the stack
 * reads, so the three cannot disagree. `compose()` is the only code a stack
 * carries, and it may branch on nothing but its own options.
 *
 * **Nothing is published by default.** Kafka, Kafka Connect and Redis have no
 * authentication worth the name out of the box, and a Connect REST API anyone
 * can reach is a way to read every database the connector can. Ports bind to
 * `127.0.0.1` until `expose` says otherwise, and saying otherwise returns a
 * warning naming what is now open.
 */

export const STACK_ROOT = '/opt/ibrahim/stacks'
/** `<stack id>-<6 hex>` — a compose project name, a directory name and a shell word */
export const STACK_NAME_RE = /^[a-z][a-z0-9-]{1,40}-[a-f0-9]{6}$/

const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/
const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/
const NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/

export type StackOptionType = 'port' | 'tag' | 'boolean' | 'host' | 'name' | 'int' | 'optional-name'

/**
 * WHERE a stack runs. One catalog entry, two answers:
 *
 *  - `kubernetes` is the production path. An operator or a StatefulSet keeps the
 *    thing running, moves it when a node dies and rolls it on upgrade — all of
 *    which the cluster does and none of which this file has to.
 *  - `docker` is the starter path: one host, one compose file, no promise of
 *    availability. It exists for the team with a server and no cluster, and it
 *    is deliberately not grown to match the other one.
 */
export const STACK_TARGETS = ['kubernetes', 'docker'] as const
export type StackTarget = (typeof STACK_TARGETS)[number]

export interface StackOption {
  /** request body key */
  key: string
  /** the variable the compose file reads from `.env` */
  env: string
  label: string
  type: StackOptionType
  default: string | number | boolean
  help?: string
  /** `int` only */
  min?: number
  max?: number
  /** which targets ask this question; absent means both */
  targets?: readonly StackTarget[]
  /**
   * Read once, when the data volume is first initialised. Changing it on a
   * running install would rewrite `.env` and change nothing, so a reconfigure
   * refuses it rather than appearing to work.
   */
  initOnly?: boolean
}

const DOCKER_ONLY = ['docker'] as const
const K8S_ONLY = ['kubernetes'] as const

export const optionAppliesTo = (option: StackOption, target: StackTarget): boolean =>
  !option.targets || option.targets.includes(target)

export interface StackSecret {
  env: string
  label: string
}

export interface StackEndpoint {
  label: string
  /** option key holding the published port */
  portOption: string
  protocol: 'http' | 'tcp' | 'postgresql' | 'redis' | 'kafka'
  path?: string
  /** only present when this boolean option is on */
  when?: string
}

export type StackValues = Record<string, string | number | boolean>

/**
 * A file the OPERATOR writes — configuration no set of typed options could
 * cover, like which database a CDC engine reads and where it sends the changes.
 *
 * It is treated as a secret from the moment it arrives, because it holds one:
 * never stored on the install row, never written to the audit trail, never
 * interpolated into a script or a manifest as text (it travels base64-encoded,
 * so nothing in it can end a heredoc or start a YAML document). What the
 * platform keeps is the fact that one was given.
 */
export interface StackInputFile {
  /** request body key under `files` */
  key: string
  label: string
  help: string
  /** docker: path under the stack directory */
  path: string
  /** docker: mode and owner, for an image that does not run as root */
  mode: string
  owner?: string
  /** kubernetes: the Secret that carries it, and what to restart when it changes */
  k8sSecret: string
  k8sWorkload: string
  /** what the form starts with; a value left as `CHANGE_ME` refuses the install */
  template: string
}

export const STACK_FILE_MAX_BYTES = 64 * 1024
export const STACK_FILE_PLACEHOLDER = 'CHANGE_ME'

export interface StackDef {
  id: string
  name: string
  description: string
  category: string
  tags: string[]
  homepageUrl: string
  docsUrl: string
  minMemoryMb: number
  options: StackOption[]
  secrets: StackSecret[]
  endpoints: StackEndpoint[]
  /** what to do once it is up — the part no compose file can do for the operator */
  nextSteps: string[]
  compose(values: StackValues, project: string): string
  /** operator-written configuration this stack cannot start without */
  files?: StackInputFile[]
  /** absent = this stack has no Kubernetes form yet */
  kubernetes?: StackKubernetes
}

/**
 * An operator a stack needs on the cluster before its own objects mean
 * anything. It is a Helm chart, pinned, installed through the same §9 Helm
 * engine as every add-on — and it is CLUSTER-WIDE: installed once, shared by
 * every stack that needs it, and never removed with any one of them.
 */
export interface StackOperator {
  id: string
  title: string
  repo: { name: string; url: string }
  chart: string
  /** pinned: an upgrade is a deliberate edit here, never "whatever is latest today" */
  version: string
  releaseName: string
  namespace: string
  values: string
}

export interface StackK8sContext {
  /** the install's name, which is also its namespace */
  namespace: string
  values: StackValues
  secrets: Record<string, string>
  /** operator-written files by key; absent when only names matter (a removal) */
  files?: Record<string, string>
}

export interface StackK8sEndpoint {
  label: string
  protocol: StackEndpoint['protocol']
  service: string
  port: number
  path?: string
}

export interface StackKubernetes {
  operator?: StackOperator
  /** every object the stack owns, its Namespace first */
  manifest(ctx: StackK8sContext): string
  endpoints: StackK8sEndpoint[]
  nextSteps: string[]
}

// ---- shared options ----------------------------------------------------------------------

const expose: StackOption = {
  key: 'expose',
  env: 'BIND_ADDR',
  label: 'Reachable from other machines',
  type: 'boolean',
  default: false,
  targets: DOCKER_ONLY,
  help: 'Off binds every port to 127.0.0.1. On publishes them on all interfaces — put a firewall in front.',
}

function storageGi(label: string, def = 10): StackOption {
  return { key: 'storageGi', env: 'STORAGE_GI', label, type: 'int', default: def, min: 1, max: 4096, targets: K8S_ONLY }
}

const storageClass: StackOption = {
  key: 'storageClass',
  env: 'STORAGE_CLASS',
  label: 'Storage class',
  type: 'optional-name',
  default: '',
  help: "Empty uses the cluster's default. A cluster with no default leaves the volume Pending until one is named.",
  targets: K8S_ONLY,
}

/** `BIND_ADDR` is the one option whose `.env` value is not its request value. */
const envValue = (option: StackOption, value: string | number | boolean): string =>
  option.env === 'BIND_ADDR' ? (value ? '0.0.0.0' : '127.0.0.1') : String(value)

// ---- compose fragments -------------------------------------------------------------------

/**
 * One Kafka broker in KRaft mode — its own controller, no ZooKeeper.
 *
 * Two listeners because a broker tells every client where to reconnect:
 * containers on the compose network are told `kafka:29092`, and anything outside
 * is told `ADVERTISED_HOST:KAFKA_PORT`. One listener cannot be right for both.
 */
const kafkaService = `  kafka:
    image: apache/kafka:\${KAFKA_TAG}
    restart: unless-stopped
    ports:
      - "\${BIND_ADDR}:\${KAFKA_PORT}:9092"
    environment:
      KAFKA_NODE_ID: "1"
      KAFKA_PROCESS_ROLES: broker,controller
      KAFKA_LISTENERS: INTERNAL://:29092,EXTERNAL://:9092,CONTROLLER://:9093
      KAFKA_ADVERTISED_LISTENERS: INTERNAL://kafka:29092,EXTERNAL://\${ADVERTISED_HOST}:\${KAFKA_PORT}
      KAFKA_LISTENER_SECURITY_PROTOCOL_MAP: INTERNAL:PLAINTEXT,EXTERNAL:PLAINTEXT,CONTROLLER:PLAINTEXT
      KAFKA_INTER_BROKER_LISTENER_NAME: INTERNAL
      KAFKA_CONTROLLER_LISTENER_NAMES: CONTROLLER
      KAFKA_CONTROLLER_QUORUM_VOTERS: 1@kafka:9093
      KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR: "1"
      KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR: "1"
      KAFKA_TRANSACTION_STATE_LOG_MIN_ISR: "1"
      KAFKA_GROUP_INITIAL_REBALANCE_DELAY_MS: "0"
      KAFKA_LOG_DIRS: /var/lib/kafka/data
    volumes:
      - kafka-data:/var/lib/kafka/data
    healthcheck:
      test: ["CMD-SHELL", "/opt/kafka/bin/kafka-broker-api-versions.sh --bootstrap-server localhost:29092 >/dev/null 2>&1"]
      interval: 10s
      timeout: 10s
      retries: 30
      start_period: 20s
`

const kafkaUiService = (withConnect: boolean): string => `  ui:
    image: ghcr.io/kafbat/kafka-ui:v1.0.0
    restart: unless-stopped
    depends_on:
      kafka:
        condition: service_healthy
    ports:
      - "\${BIND_ADDR}:\${UI_PORT}:8080"
    environment:
      KAFKA_CLUSTERS_0_NAME: ibrahim
      KAFKA_CLUSTERS_0_BOOTSTRAPSERVERS: kafka:29092
${
  withConnect
    ? `      KAFKA_CLUSTERS_0_KAFKACONNECT_0_NAME: debezium
      KAFKA_CLUSTERS_0_KAFKACONNECT_0_ADDRESS: http://connect:8083
`
    : ''
}`

const kafkaOptions: StackOption[] = [
  { key: 'kafkaTag', env: 'KAFKA_TAG', label: 'Kafka version', type: 'tag', default: '3.9.0', targets: DOCKER_ONLY },
  { key: 'kafkaPort', env: 'KAFKA_PORT', label: 'Kafka port', type: 'port', default: 9092, targets: DOCKER_ONLY },
  {
    key: 'advertisedHost',
    env: 'ADVERTISED_HOST',
    label: 'Address clients outside the host use',
    type: 'host',
    default: 'localhost',
    help: 'Kafka tells every client where to reconnect. Leave as localhost unless other machines connect; then it must be a name they resolve.',
    targets: DOCKER_ONLY,
  },
  { key: 'withUi', env: 'WITH_UI', label: 'Include Kafka UI', type: 'boolean', default: false, targets: DOCKER_ONLY },
  { key: 'uiPort', env: 'UI_PORT', label: 'Kafka UI port', type: 'port', default: 8088, targets: DOCKER_ONLY },
  {
    key: 'brokers',
    env: 'BROKERS',
    label: 'Brokers',
    type: 'int',
    default: 1,
    min: 1,
    max: 9,
    help: 'One is a development cluster. Three survives the loss of a node, and needs three nodes to spread across.',
    targets: K8S_ONLY,
  },
  storageGi('Storage per broker (GiB)'),
  storageClass,
]

const header = (project: string, title: string): string => `# Generated by Ibrahim — ${title}\nname: ibrahim-${project}\nservices:\n`

// ---- kubernetes fragments -------------------------------------------------------------

const STRIMZI: StackOperator = {
  id: 'strimzi',
  title: 'Strimzi Kafka operator',
  repo: { name: 'strimzi', url: 'https://strimzi.io/charts/' },
  chart: 'strimzi-kafka-operator',
  version: '1.2.0',
  releaseName: 'strimzi-cluster-operator',
  namespace: 'strimzi',
  // one operator for the whole cluster: every stack lands in a namespace of its own
  values: 'watchAnyNamespace: true\n',
}

const namespaceDoc = (namespace: string): string => `apiVersion: v1
kind: Namespace
metadata:
  name: ${namespace}
  labels:
    app.kubernetes.io/managed-by: ibrahim
`

const classLine = (values: StackValues, indent: string): string =>
  values.storageClass ? `${indent}storageClassName: ${values.storageClass}\n` : ''

/**
 * A KRaft Kafka the Strimzi operator runs: brokers that are their own
 * controllers, one PersistentVolumeClaim each.
 *
 * `deleteClaim: false` is the whole "removing a stack keeps its data" promise
 * on this target — the operator leaves the claims behind when the Kafka goes.
 * The replication settings follow the broker count, because a factor of three
 * on one broker never becomes ready and a factor of one on three is a cluster
 * that loses data the first time a node does.
 */
function kafkaCluster({ namespace, values }: StackK8sContext): string {
  const brokers = Number(values.brokers)
  const factor = Math.min(brokers, 3)
  const minIsr = Math.max(1, factor - 1)
  const storageClassLine = values.storageClass ? `          class: ${values.storageClass}\n` : ''
  return `---
apiVersion: kafka.strimzi.io/v1
kind: KafkaNodePool
metadata:
  name: dual-role
  namespace: ${namespace}
  labels:
    strimzi.io/cluster: kafka
spec:
  replicas: ${brokers}
  roles:
    - controller
    - broker
  storage:
    type: jbod
    volumes:
      - id: 0
        type: persistent-claim
        size: ${values.storageGi}Gi
        deleteClaim: false
        kraftMetadata: shared
${storageClassLine}---
apiVersion: kafka.strimzi.io/v1
kind: Kafka
metadata:
  name: kafka
  namespace: ${namespace}
spec:
  kafka:
    listeners:
      - name: plain
        port: 9092
        type: internal
        tls: false
    config:
      offsets.topic.replication.factor: ${factor}
      transaction.state.log.replication.factor: ${factor}
      transaction.state.log.min.isr: ${minIsr}
      default.replication.factor: ${factor}
      min.insync.replicas: ${minIsr}
  entityOperator:
    topicOperator: {}
    userOperator: {}
`
}

const KAFKA_BOOTSTRAP = 'kafka-kafka-bootstrap'

/**
 * Kafka Connect with the Debezium connectors, as a plain Deployment.
 *
 * Not a Strimzi `KafkaConnect`: that resource wants an image laid out the way
 * Strimzi builds them, and building one needs a registry to push to. The
 * Debezium image is the one its own documentation runs, it stores everything in
 * Kafka topics, and so it is stateless here — which is exactly what a
 * Deployment is for. Its internal topics take the cluster's replication factor,
 * or a three-broker Kafka would refuse every write to them.
 */
function debeziumConnect({ namespace, values }: StackK8sContext): string {
  const factor = Math.min(Number(values.brokers), 3)
  return `---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: connect
  namespace: ${namespace}
  labels:
    app.kubernetes.io/name: connect
spec:
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: connect
  template:
    metadata:
      labels:
        app.kubernetes.io/name: connect
    spec:
      containers:
        - name: connect
          image: quay.io/debezium/connect:${values.debeziumTag}
          ports:
            - name: rest
              containerPort: 8083
          env:
            - name: BOOTSTRAP_SERVERS
              value: ${KAFKA_BOOTSTRAP}:9092
            - name: GROUP_ID
              value: ibrahim-connect
            - name: CONFIG_STORAGE_TOPIC
              value: connect_configs
            - name: OFFSET_STORAGE_TOPIC
              value: connect_offsets
            - name: STATUS_STORAGE_TOPIC
              value: connect_statuses
            - name: CONNECT_CONFIG_STORAGE_REPLICATION_FACTOR
              value: "${factor}"
            - name: CONNECT_OFFSET_STORAGE_REPLICATION_FACTOR
              value: "${factor}"
            - name: CONNECT_STATUS_STORAGE_REPLICATION_FACTOR
              value: "${factor}"
          readinessProbe:
            httpGet:
              path: /connectors
              port: rest
            initialDelaySeconds: 20
            periodSeconds: 10
            failureThreshold: 30
          resources:
            requests:
              cpu: 250m
              memory: 768Mi
---
apiVersion: v1
kind: Service
metadata:
  name: connect
  namespace: ${namespace}
spec:
  selector:
    app.kubernetes.io/name: connect
  ports:
    - name: rest
      port: 8083
      targetPort: rest
`
}

/**
 * One server as a StatefulSet with one claim. This is the SAME shape as the
 * docker stack — a single instance — with the cluster doing what the host could
 * not: restarting it elsewhere when its node goes. It is not replication; a
 * database that must survive losing its volume wants an operator, and this
 * entry says so in its next steps.
 */
function singleServer(opts: {
  ctx: StackK8sContext
  name: string
  image: string
  port: number
  mountPath: string
  secretEnv: string
  env: string
  args?: string
  readiness: string
}): string {
  const { namespace, values, secrets } = opts.ctx
  return `---
apiVersion: v1
kind: Secret
metadata:
  name: ${opts.name}
  namespace: ${namespace}
type: Opaque
stringData:
  ${opts.secretEnv}: "${secrets[opts.secretEnv] ?? ''}"
---
apiVersion: v1
kind: Service
metadata:
  name: ${opts.name}
  namespace: ${namespace}
spec:
  selector:
    app.kubernetes.io/name: ${opts.name}
  ports:
    - name: main
      port: ${opts.port}
      targetPort: main
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: ${opts.name}
  namespace: ${namespace}
  labels:
    app.kubernetes.io/name: ${opts.name}
spec:
  serviceName: ${opts.name}
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: ${opts.name}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: ${opts.name}
    spec:
      containers:
        - name: ${opts.name}
          image: ${opts.image}
${opts.args ?? ''}          ports:
            - name: main
              containerPort: ${opts.port}
          env:
            - name: ${opts.secretEnv}
              valueFrom:
                secretKeyRef:
                  name: ${opts.name}
                  key: ${opts.secretEnv}
${opts.env}          readinessProbe:
            exec:
              command: ${opts.readiness}
            initialDelaySeconds: 5
            periodSeconds: 10
          volumeMounts:
            - name: data
              mountPath: ${opts.mountPath}
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes:
          - ReadWriteOnce
${classLine(values, '        ')}        resources:
          requests:
            storage: ${values.storageGi}Gi
`
}

const K8S_KAFKA_NOTES = [
  'Reachable inside the cluster only. Expose it deliberately — a port-forward for a look, a listener of type loadbalancer or an ingress for real traffic.',
  'The Strimzi operator is installed once per cluster, in the `strimzi` namespace, and is left in place when a stack is removed: other stacks may be using it.',
]

// ---- the stacks --------------------------------------------------------------------------

const debezium: StackDef = {
  id: 'debezium',
  name: 'Debezium + Kafka',
  description:
    'Change data capture: Kafka Connect with the Debezium connectors, and the single-node Kafka it writes to. Streams row changes out of PostgreSQL, MySQL, SQL Server, MongoDB and Oracle.',
  category: 'streaming',
  tags: ['cdc', 'kafka', 'kafka-connect', 'debezium'],
  homepageUrl: 'https://debezium.io',
  docsUrl: 'https://debezium.io/documentation/reference/stable/',
  minMemoryMb: 2048,
  options: [
    { key: 'debeziumTag', env: 'DEBEZIUM_TAG', label: 'Debezium version', type: 'tag', default: '3.0' },
    { key: 'connectPort', env: 'CONNECT_PORT', label: 'Kafka Connect REST port', type: 'port', default: 8083, targets: DOCKER_ONLY },
    ...kafkaOptions,
    expose,
  ],
  secrets: [],
  endpoints: [
    { label: 'Kafka Connect REST', portOption: 'connectPort', protocol: 'http', path: '/connectors' },
    { label: 'Kafka bootstrap', portOption: 'kafkaPort', protocol: 'kafka' },
    { label: 'Kafka UI', portOption: 'uiPort', protocol: 'http', when: 'withUi' },
  ],
  nextSteps: [
    'No connector is registered yet. POST a connector config to the Kafka Connect REST endpoint (/connectors) naming the database to capture.',
    'The source database must be reachable FROM the host, and prepared for CDC (PostgreSQL: wal_level=logical; MySQL: binlog_format=ROW).',
    'This is one broker with replication factor 1 — a development and small-production shape, not a highly available one.',
  ],
  compose: (values, project) =>
    `${header(project, 'Debezium + Kafka')}${kafkaService}  connect:
    image: quay.io/debezium/connect:\${DEBEZIUM_TAG}
    restart: unless-stopped
    depends_on:
      kafka:
        condition: service_healthy
    ports:
      - "\${BIND_ADDR}:\${CONNECT_PORT}:8083"
    environment:
      BOOTSTRAP_SERVERS: kafka:29092
      GROUP_ID: ibrahim-connect
      CONFIG_STORAGE_TOPIC: connect_configs
      OFFSET_STORAGE_TOPIC: connect_offsets
      STATUS_STORAGE_TOPIC: connect_statuses
    healthcheck:
      test: ["CMD-SHELL", "curl -fsS http://localhost:8083/connectors >/dev/null"]
      interval: 10s
      timeout: 5s
      retries: 30
      start_period: 30s
${values.withUi ? kafkaUiService(true) : ''}volumes:
  kafka-data:
`,
  kubernetes: {
    operator: STRIMZI,
    manifest: (ctx) => `${namespaceDoc(ctx.namespace)}${kafkaCluster(ctx)}${debeziumConnect(ctx)}`,
    endpoints: [
      { label: 'Kafka Connect REST', protocol: 'http', service: 'connect', port: 8083, path: '/connectors' },
      { label: 'Kafka bootstrap', protocol: 'kafka', service: KAFKA_BOOTSTRAP, port: 9092 },
    ],
    nextSteps: [
      'No connector is registered yet. POST a connector config to the Kafka Connect REST endpoint (/connectors) naming the database to capture.',
      'The source database must be reachable FROM the cluster, and prepared for CDC (PostgreSQL: wal_level=logical; MySQL: binlog_format=ROW).',
      ...K8S_KAFKA_NOTES,
    ],
  },
}

const kafka: StackDef = {
  id: 'kafka',
  name: 'Apache Kafka',
  description: 'A single Kafka broker in KRaft mode — no ZooKeeper — with an optional web UI.',
  category: 'streaming',
  tags: ['kafka', 'messaging', 'event-streaming'],
  homepageUrl: 'https://kafka.apache.org',
  docsUrl: 'https://kafka.apache.org/documentation/',
  minMemoryMb: 1024,
  options: [...kafkaOptions, expose],
  secrets: [],
  endpoints: [
    { label: 'Kafka bootstrap', portOption: 'kafkaPort', protocol: 'kafka' },
    { label: 'Kafka UI', portOption: 'uiPort', protocol: 'http', when: 'withUi' },
  ],
  nextSteps: [
    'The broker accepts unauthenticated PLAINTEXT connections. Keep it unexposed, or put it behind a private network.',
    'This is one broker with replication factor 1 — losing the host loses the data.',
  ],
  compose: (values, project) =>
    `${header(project, 'Apache Kafka')}${kafkaService}${values.withUi ? kafkaUiService(false) : ''}volumes:
  kafka-data:
`,
  kubernetes: {
    operator: STRIMZI,
    manifest: (ctx) => `${namespaceDoc(ctx.namespace)}${kafkaCluster(ctx)}`,
    endpoints: [{ label: 'Kafka bootstrap', protocol: 'kafka', service: KAFKA_BOOTSTRAP, port: 9092 }],
    nextSteps: [
      'The plain listener accepts unauthenticated connections from anything in the cluster. Add a NetworkPolicy, or a TLS listener with authentication, before it holds anything sensitive.',
      ...K8S_KAFKA_NOTES,
    ],
  },
}

const postgres: StackDef = {
  id: 'postgres',
  name: 'PostgreSQL',
  description: 'One PostgreSQL server with a generated superuser password and a named volume for its data.',
  category: 'database',
  tags: ['postgresql', 'sql', 'database'],
  homepageUrl: 'https://www.postgresql.org',
  docsUrl: 'https://www.postgresql.org/docs/',
  minMemoryMb: 512,
  options: [
    { key: 'postgresTag', env: 'POSTGRES_TAG', label: 'PostgreSQL version', type: 'tag', default: '16' },
    { key: 'port', env: 'POSTGRES_PORT', label: 'Port', type: 'port', default: 5432, targets: DOCKER_ONLY },
    { key: 'database', env: 'POSTGRES_DB', label: 'Database name', type: 'name', default: 'app', initOnly: true },
    storageGi('Storage (GiB)'),
    storageClass,
    expose,
  ],
  secrets: [{ env: 'POSTGRES_PASSWORD', label: 'Password for user "postgres"' }],
  endpoints: [{ label: 'PostgreSQL', portOption: 'port', protocol: 'postgresql' }],
  nextSteps: [
    'The password is shown once, here. It also lives in the stack directory on the host, in `.env` (mode 600).',
    'Nothing backs this database up. Schedule pg_dump or volume snapshots before it holds anything you need.',
  ],
  compose: (_values, project) =>
    `${header(project, 'PostgreSQL')}  postgres:
    image: postgres:\${POSTGRES_TAG}
    restart: unless-stopped
    ports:
      - "\${BIND_ADDR}:\${POSTGRES_PORT}:5432"
    environment:
      POSTGRES_PASSWORD: "\${POSTGRES_PASSWORD}"
      POSTGRES_DB: "\${POSTGRES_DB}"
    volumes:
      - postgres-data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 10s
      timeout: 5s
      retries: 30
volumes:
  postgres-data:
`,
  kubernetes: {
    manifest: (ctx) =>
      `${namespaceDoc(ctx.namespace)}${singleServer({
        ctx,
        name: 'postgres',
        image: `postgres:${ctx.values.postgresTag}`,
        port: 5432,
        mountPath: '/var/lib/postgresql/data',
        secretEnv: 'POSTGRES_PASSWORD',
        // a fresh volume has a lost+found at its root, which initdb refuses to share
        env: `            - name: POSTGRES_DB
              value: ${ctx.values.database}
            - name: PGDATA
              value: /var/lib/postgresql/data/pgdata
`,
        readiness: '["pg_isready", "-U", "postgres"]',
      })}`,
    endpoints: [{ label: 'PostgreSQL', protocol: 'postgresql', service: 'postgres', port: 5432 }],
    nextSteps: [
      'The password is shown once, here. It also lives in the `postgres` Secret of the stack namespace.',
      'This is ONE instance on one volume: the cluster restarts it elsewhere if its node dies, but there is no replica and no backup. For either, run a PostgreSQL operator instead.',
      'Reachable inside the cluster only.',
    ],
  },
}

const redis: StackDef = {
  id: 'redis',
  name: 'Redis',
  description: 'One Redis server with a generated password and append-only persistence.',
  category: 'database',
  tags: ['redis', 'cache', 'queue'],
  homepageUrl: 'https://redis.io',
  docsUrl: 'https://redis.io/docs/',
  minMemoryMb: 256,
  options: [
    { key: 'redisTag', env: 'REDIS_TAG', label: 'Redis version', type: 'tag', default: '7' },
    { key: 'port', env: 'REDIS_PORT', label: 'Port', type: 'port', default: 6379, targets: DOCKER_ONLY },
    storageGi('Storage (GiB)', 5),
    storageClass,
    expose,
  ],
  secrets: [{ env: 'REDIS_PASSWORD', label: 'Password' }],
  endpoints: [{ label: 'Redis', portOption: 'port', protocol: 'redis' }],
  nextSteps: ['The password is shown once, here. It also lives in the stack directory on the host, in `.env` (mode 600).'],
  compose: (_values, project) =>
    `${header(project, 'Redis')}  redis:
    image: redis:\${REDIS_TAG}
    restart: unless-stopped
    command: ["redis-server", "--requirepass", "\${REDIS_PASSWORD}", "--appendonly", "yes"]
    ports:
      - "\${BIND_ADDR}:\${REDIS_PORT}:6379"
    volumes:
      - redis-data:/data
    healthcheck:
      test: ["CMD-SHELL", "redis-cli -a \\"$$REDIS_PASSWORD\\" --no-auth-warning ping | grep -q PONG"]
      interval: 10s
      timeout: 5s
      retries: 30
    environment:
      REDIS_PASSWORD: "\${REDIS_PASSWORD}"
volumes:
  redis-data:
`,
  kubernetes: {
    manifest: (ctx) =>
      `${namespaceDoc(ctx.namespace)}${singleServer({
        ctx,
        name: 'redis',
        image: `redis:${ctx.values.redisTag}`,
        port: 6379,
        mountPath: '/data',
        secretEnv: 'REDIS_PASSWORD',
        env: '',
        // $(VAR) is expanded by the kubelet from the container's own environment
        args: `          args: ["--requirepass", "$(REDIS_PASSWORD)", "--appendonly", "yes"]
`,
        readiness: '["sh", "-c", "redis-cli -a \\"$REDIS_PASSWORD\\" --no-auth-warning ping | grep -q PONG"]',
      })}`,
    endpoints: [{ label: 'Redis', protocol: 'redis', service: 'redis', port: 6379 }],
    nextSteps: [
      'The password is shown once, here. It also lives in the `redis` Secret of the stack namespace.',
      'This is ONE instance on one volume, not a replicated Redis. Reachable inside the cluster only.',
    ],
  },
}

/**
 * Debezium Server — change data capture with no Kafka in it. One process reads
 * a database's log and writes each change straight to a sink: Redis Streams,
 * an HTTP endpoint, Kinesis, Pub/Sub, NATS, Pulsar and more.
 *
 * Which database and which sink is the whole configuration, and it is too wide
 * for typed options — so it is the operator's own `application.properties`,
 * started from a template. The one thing the template must not lose is where
 * the position is kept: `data/` is the stack's volume, and an engine that
 * forgot its offset re-reads the table from the beginning.
 */
const DEBEZIUM_SERVER_CONFIG = `# ── Source: the database whose changes are captured ─────────────────────────
debezium.source.connector.class=io.debezium.connector.postgresql.PostgresConnector
debezium.source.database.hostname=${STACK_FILE_PLACEHOLDER}
debezium.source.database.port=5432
debezium.source.database.user=${STACK_FILE_PLACEHOLDER}
debezium.source.database.password=${STACK_FILE_PLACEHOLDER}
debezium.source.database.dbname=${STACK_FILE_PLACEHOLDER}
debezium.source.plugin.name=pgoutput
# prefix of every stream / topic this server writes
debezium.source.topic.prefix=app

# ── Position: kept on the stack's volume. Do not move these out of data/ ─────
debezium.source.offset.storage.file.filename=data/offsets.dat
debezium.source.offset.flush.interval.ms=0
debezium.source.schema.history.internal=io.debezium.storage.file.history.FileSchemaHistory
debezium.source.schema.history.internal.file.filename=data/schema-history.dat

# ── Sink: where each change is sent ─────────────────────────────────────────
debezium.sink.type=redis
debezium.sink.redis.address=${STACK_FILE_PLACEHOLDER}:6379
debezium.sink.redis.password=${STACK_FILE_PLACEHOLDER}

quarkus.log.console.json=false
`

/** uid of the `jboss` user the Debezium images run as */
const DEBEZIUM_UID = 185

const debeziumServer: StackDef = {
  id: 'debezium-server',
  name: 'Debezium Server',
  description:
    'Change data capture without Kafka: reads a database log and sends each change straight to Redis Streams, an HTTP endpoint, Kinesis, Pub/Sub, NATS or Pulsar.',
  category: 'streaming',
  tags: ['cdc', 'debezium', 'standalone', 'redis', 'kinesis', 'pubsub'],
  homepageUrl: 'https://debezium.io',
  docsUrl: 'https://debezium.io/documentation/reference/stable/operations/debezium-server.html',
  minMemoryMb: 512,
  options: [
    { key: 'serverTag', env: 'SERVER_TAG', label: 'Debezium version', type: 'tag', default: '3.0' },
    { key: 'port', env: 'HEALTH_PORT', label: 'Health port', type: 'port', default: 8080, targets: DOCKER_ONLY },
    storageGi('Storage for offsets (GiB)', 1),
    storageClass,
    expose,
  ],
  secrets: [],
  files: [
    {
      key: 'config',
      label: 'application.properties',
      help: 'The source database and the sink. Replace every CHANGE_ME. It holds credentials, so it is never stored by the platform — keep your own copy.',
      path: 'config/application.properties',
      // bind-mounted as one file into a container that is not root
      mode: '440',
      owner: `${DEBEZIUM_UID}:0`,
      k8sSecret: 'debezium-config',
      k8sWorkload: 'statefulset/debezium',
      template: DEBEZIUM_SERVER_CONFIG,
    },
  ],
  endpoints: [{ label: 'Health', portOption: 'port', protocol: 'http', path: '/q/health' }],
  nextSteps: [
    'The source database must be reachable from here and prepared for CDC (PostgreSQL: wal_level=logical and a user with REPLICATION; MySQL: binlog_format=ROW).',
    'A wrong setting does not fail the install — the container starts and exits. Check its status, then its logs.',
    'To change the configuration later, use Edit configuration on the install: the file is replaced in place and the position survives on the volume. Removing and installing again starts a NEW volume, and with it a new snapshot.',
  ],
  // only the one file is mounted: the image keeps libraries of its own in config/
  compose: (_values, project) =>
    `${header(project, 'Debezium Server')}  debezium:
    image: quay.io/debezium/server:\${SERVER_TAG}
    restart: unless-stopped
    ports:
      - "\${BIND_ADDR}:\${HEALTH_PORT}:8080"
    volumes:
      - ./config/application.properties:/debezium/config/application.properties:ro
      - debezium-data:/debezium/data
    healthcheck:
      test: ["CMD-SHELL", "curl -fsS http://localhost:8080/q/health/ready >/dev/null"]
      interval: 10s
      timeout: 5s
      retries: 30
      start_period: 20s
volumes:
  debezium-data:
`,
  kubernetes: {
    manifest: ({ namespace, values, files }) => `${namespaceDoc(namespace)}---
apiVersion: v1
kind: Secret
metadata:
  name: debezium-config
  namespace: ${namespace}
type: Opaque
data:
  application.properties: ${Buffer.from(files?.config ?? '', 'utf8').toString('base64')}
---
apiVersion: v1
kind: Service
metadata:
  name: debezium
  namespace: ${namespace}
spec:
  selector:
    app.kubernetes.io/name: debezium
  ports:
    - name: http
      port: 8080
      targetPort: http
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: debezium
  namespace: ${namespace}
  labels:
    app.kubernetes.io/name: debezium
spec:
  serviceName: debezium
  # one reader per replication slot: a second replica would fight the first for it
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: debezium
  template:
    metadata:
      labels:
        app.kubernetes.io/name: debezium
    spec:
      securityContext:
        fsGroup: ${DEBEZIUM_UID}
      containers:
        - name: debezium
          image: quay.io/debezium/server:${values.serverTag}
          ports:
            - name: http
              containerPort: 8080
          readinessProbe:
            httpGet:
              path: /q/health/ready
              port: http
            initialDelaySeconds: 10
            periodSeconds: 10
          resources:
            requests:
              cpu: 100m
              memory: 384Mi
          volumeMounts:
            - name: config
              mountPath: /debezium/config/application.properties
              subPath: application.properties
              readOnly: true
            - name: data
              mountPath: /debezium/data
      volumes:
        - name: config
          secret:
            secretName: debezium-config
            defaultMode: 0440
  volumeClaimTemplates:
    - metadata:
        name: data
      spec:
        accessModes:
          - ReadWriteOnce
${classLine(values, '        ')}        resources:
          requests:
            storage: ${values.storageGi}Gi
`,
    endpoints: [{ label: 'Health', protocol: 'http', service: 'debezium', port: 8080, path: '/q/health' }],
    nextSteps: [
      'The source database must be reachable from the cluster and prepared for CDC (PostgreSQL: wal_level=logical and a user with REPLICATION; MySQL: binlog_format=ROW).',
      'A wrong setting does not fail the install — the pod starts and crash-loops. Check its status, then its logs.',
      'The configuration lives in the `debezium-config` Secret of the stack namespace. To change it, remove this install keeping its data and install again: the position survives on the volume claim.',
    ],
  },
}

/** Mutable, like `APP_CATALOG`, so a test can register a stack of its own. */
export const STACK_CATALOG: Record<string, StackDef> = {
  debezium,
  'debezium-server': debeziumServer,
  kafka,
  postgres,
  redis,
}

export function getStack(stackId: string): StackDef {
  const stack = STACK_CATALOG[stackId]
  if (!stack) throw errors.notFound('stack', stackId)
  return stack
}

export const listStacks = (): StackDef[] => Object.values(STACK_CATALOG)

export const serializeStack = (stack: StackDef) => ({
  id: stack.id,
  name: stack.name,
  description: stack.description,
  category: stack.category,
  tags: stack.tags,
  homepageUrl: stack.homepageUrl,
  docsUrl: stack.docsUrl,
  minMemoryMb: stack.minMemoryMb,
  // production first: the order a picker should offer them in
  targets: stackTargets(stack),
  options: stack.options.map(({ key, label, type, default: def, help, min, max, targets, initOnly }) => ({
    key,
    label,
    type,
    default: def,
    help: help ?? null,
    min: min ?? null,
    max: max ?? null,
    targets: targets ?? STACK_TARGETS,
    initOnly: initOnly ?? false,
  })),
  secrets: stack.secrets.map((s) => s.label),
  // the template is a starting point with placeholders in it, never anyone's real file
  files: (stack.files ?? []).map(({ key, label, help, template }) => ({ key, label, help, template })),
  endpoints: stack.endpoints,
  nextSteps: stack.nextSteps,
  kubernetes: stack.kubernetes
    ? {
        operator: stack.kubernetes.operator
          ? {
              title: stack.kubernetes.operator.title,
              chart: stack.kubernetes.operator.chart,
              version: stack.kubernetes.operator.version,
              namespace: stack.kubernetes.operator.namespace,
            }
          : null,
        nextSteps: stack.kubernetes.nextSteps,
      }
    : null,
})

export const stackTargets = (stack: StackDef): StackTarget[] =>
  STACK_TARGETS.filter((target) => target === 'docker' || Boolean(stack.kubernetes))

// ---- options -----------------------------------------------------------------------------

const optionSchema = (option: StackOption): z.ZodTypeAny => {
  switch (option.type) {
    case 'port':
      return z.coerce.number().int().min(1024).max(65535).default(option.default as number)
    case 'boolean':
      // a query string says "true"; `z.coerce.boolean` would read "false" as true
      return z
        .union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')])
        .default(option.default as boolean)
    case 'tag':
      return z.string().regex(TAG_RE, 'letters, digits, dot, dash, underscore').default(option.default as string)
    case 'host':
      return z.string().regex(HOST_RE, 'a hostname or an IPv4 address').default(option.default as string)
    case 'name':
      return z.string().regex(NAME_RE, 'lowercase letters, digits and underscores').default(option.default as string)
    case 'int':
      return z.coerce
        .number()
        .int()
        .min(option.min ?? 0)
        .max(option.max ?? Number.MAX_SAFE_INTEGER)
        .default(option.default as number)
    case 'optional-name':
      // a Kubernetes object name, or nothing at all
      return z
        .string()
        .regex(/^([a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?)?$/, 'a Kubernetes object name, or empty')
        .default(option.default as string)
  }
}

/**
 * Every value that reaches a file on the host passes through here, and every
 * type's grammar excludes whitespace, quotes and `$` — which is what lets the
 * `.env` be written without quoting and the compose file without escaping.
 * Unknown keys are refused rather than dropped: a typo'd `conectPort` that was
 * silently ignored would install on the default port and look like it worked.
 */
export function parseStackOptions(stack: StackDef, input: unknown, target: StackTarget = 'docker'): StackValues {
  if (target === 'kubernetes' && !stack.kubernetes) {
    throw errors.badRequest('stack_target_unsupported', `${stack.name} has no Kubernetes form — install it on a server instead`)
  }
  // only the questions this target asks: a port published on a host means
  // nothing on a cluster, and accepting it there would suggest it did
  const asked = stack.options.filter((option) => optionAppliesTo(option, target))
  const shape = Object.fromEntries(asked.map((option) => [option.key, optionSchema(option)]))
  const values = z.object(shape).strict().parse(input ?? {}) as StackValues
  const ports = asked
    .filter((o) => o.type === 'port')
    // a port nothing will listen on cannot collide
    .filter((o) => o.key !== 'uiPort' || values.withUi)
    .map((o) => values[o.key])
  if (new Set(ports).size !== ports.length) {
    throw errors.badRequest('stack_port_conflict', 'Two services of this stack were given the same port')
  }
  return values
}

/**
 * The operator's files, checked for the things that are certainly mistakes: a
 * stack that needs one and got none, a template nobody filled in, something far
 * too large to be configuration. What the file SAYS is the stack's business.
 *
 * `partial` is a reconfigure: a file that was not sent stays as it is on the
 * target, because the platform never kept a copy to send back.
 */
export function parseStackFiles(stack: StackDef, input: unknown, opts: { partial?: boolean } = {}): Record<string, string> {
  const wanted = stack.files ?? []
  const given = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const unknown = Object.keys(given).find((key) => !wanted.some((f) => f.key === key))
  if (unknown) throw errors.badRequest('stack_file_unknown', `${stack.name} takes no file named "${unknown}"`)
  const out: Record<string, string> = {}
  for (const file of wanted) {
    const content = given[file.key]
    if (opts.partial && (content === undefined || (typeof content === 'string' && !content.trim()))) continue
    if (typeof content !== 'string' || !content.trim()) {
      throw errors.badRequest('stack_file_required', `${stack.name} needs its ${file.label} — it cannot start without one`)
    }
    if (Buffer.byteLength(content, 'utf8') > STACK_FILE_MAX_BYTES) {
      throw errors.badRequest('stack_file_too_large', `${file.label} is larger than ${STACK_FILE_MAX_BYTES / 1024} KB`)
    }
    if (content.includes('\0')) throw errors.badRequest('stack_file_invalid', `${file.label} is not text`)
    if (content.includes(STACK_FILE_PLACEHOLDER)) {
      throw errors.badRequest(
        'stack_file_unfilled',
        `${file.label} still contains ${STACK_FILE_PLACEHOLDER} — replace every one with your own value`,
      )
    }
    out[file.key] = content.endsWith('\n') ? content : `${content}\n`
  }
  return out
}

export const generateStackSecret = (): string => randomBytes(24).toString('base64url')

export const generateStackSecrets = (stack: StackDef): Record<string, string> =>
  Object.fromEntries(stack.secrets.map((s) => [s.env, generateStackSecret()]))

export const newStackName = (stack: StackDef): string => `${stack.id}-${randomBytes(3).toString('hex')}`

// ---- files -------------------------------------------------------------------------------

export interface StackFile {
  path: string
  content: string
  mode: string
  owner?: string
  /** written by the operator: never interpolated into a script as text */
  untrusted?: boolean
}

const optionEnvLines = (stack: StackDef, values: StackValues): string[] =>
  stack.options
    .filter((option) => optionAppliesTo(option, 'docker'))
    .map((option) => `${option.env}=${envValue(option, values[option.key]!)}`)

/** Compose file + `.env`. Secrets live only in `.env` (0600), never in compose. */
export function stackFiles(
  stack: StackDef,
  values: StackValues,
  secrets: Record<string, string>,
  project: string,
  inputs: Record<string, string> = {},
): StackFile[] {
  const env = [...optionEnvLines(stack, values), ...stack.secrets.map((s) => `${s.env}=${secrets[s.env] ?? ''}`)].join('\n')
  return [
    { path: 'docker-compose.yml', content: stack.compose(values, project), mode: '644' },
    { path: '.env', content: `${env}\n`, mode: '600' },
    ...(stack.files ?? []).map((file) => ({
      path: file.path,
      content: inputs[file.key] ?? file.template,
      mode: file.mode,
      owner: file.owner,
      untrusted: true,
    })),
  ]
}

export interface ResolvedEndpoint {
  label: string
  protocol: StackEndpoint['protocol']
  port: number
  /** null while the stack is bound to loopback — it is only reachable from the host itself */
  url: string | null
  localUrl: string
}

const urlFor = (endpoint: StackEndpoint, host: string, port: number): string =>
  endpoint.protocol === 'http' ? `http://${host}:${port}${endpoint.path ?? ''}` : `${host}:${port}`

export function stackEndpoints(stack: StackDef, values: StackValues, host: string | null): ResolvedEndpoint[] {
  return stack.endpoints
    .filter((endpoint) => !endpoint.when || values[endpoint.when] === true)
    .map((endpoint) => {
      const port = Number(values[endpoint.portOption])
      return {
        label: endpoint.label,
        protocol: endpoint.protocol,
        port,
        url: values.expose && host ? urlFor(endpoint, host, port) : null,
        localUrl: urlFor(endpoint, 'localhost', port),
      }
    })
}

/** What turning `expose` on opened, said in the response rather than discovered later. */
export function stackWarnings(stack: StackDef, values: StackValues): string[] {
  if (!values.expose) return []
  const open = stackEndpoints(stack, values, 'host').map((e) => `${e.label} (${e.port})`)
  return [
    `Published on every interface: ${open.join(', ')}. ${
      stack.secrets.length > 0 ? 'A password protects it; a firewall should too.' : 'These have no authentication — restrict them with a firewall.'
    }`,
  ]
}

// ---- scripts -----------------------------------------------------------------------------

export const STACK_RESULT_MARKER = 'IBRAHIM_STACK_RESULT '
export const STACK_STATUS_BEGIN = 'IBRAHIM_STACK_PS_BEGIN'
export const STACK_STATUS_END = 'IBRAHIM_STACK_PS_END'

const HEREDOC = 'IBRAHIM_STACK_EOF'

export const stackDir = (project: string): string => {
  if (!STACK_NAME_RE.test(project)) throw errors.badRequest('bad_stack_name', `invalid stack name "${project}"`)
  return `${STACK_ROOT}/${project}`
}

/** Shell that writes each file under `$DIR`, with its mode and owner. */
function fileWrites(files: StackFile[]): string {
  return files
    .map((f) => {
      const target = `"$DIR/${f.path}"`
      const dir = f.path.includes('/') ? `mkdir -p "$DIR/${f.path.slice(0, f.path.lastIndexOf('/'))}"\n` : ''
      const owner = f.owner ? `\nchown ${f.owner} ${target}` : ''
      // An operator's file may contain anything, including this script's own
      // heredoc marker. Base64 has no character a shell reads, so it cannot
      // end a quote or begin a command.
      if (f.untrusted) {
        const encoded = Buffer.from(f.content, 'utf8').toString('base64')
        return `${dir}( umask 077; printf '%s' '${encoded}' | base64 -d > ${target} )\nchmod ${f.mode} ${target}${owner}`
      }
      return `${dir}( umask ${f.mode === '600' ? '077' : '022'}; cat > ${target} <<'${HEREDOC}'
${f.content}${HEREDOC}
)
chmod ${f.mode} ${target}${owner}`
    })
    .join('\n')
}

/**
 * Bash body for `run-script`. Returns in seconds: `pull && up` is started
 * detached, because the command sweep settles anything still dispatched ~90s
 * after issue and a first image pull takes longer than that. Progress is then
 * read back with `stackStatusScript`.
 *
 * The heredocs are QUOTED, so `${VAR}` in a compose file reaches the disk as
 * written and is resolved by compose from `.env`, not by this shell.
 */
export function stackInstallScript(stack: StackDef, files: StackFile[], project: string): string {
  const dir = stackDir(project)
  const writes = fileWrites(files)
  return `set -euo pipefail
DIR=${dir}
command -v docker >/dev/null 2>&1 || { echo "docker is not installed on this host — install Docker Engine first" >&2; exit 20; }
docker compose version >/dev/null 2>&1 || { echo "the docker compose plugin is missing — install docker-compose-plugin" >&2; exit 21; }
mem_kb=$(awk '/MemTotal/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)
if [ "\${mem_kb:-0}" -lt ${stack.minMemoryMb * 1000} ]; then echo "warning: under ${stack.minMemoryMb} MB RAM — ${stack.name} may fail to start" >&2; fi
mkdir -p "$DIR"
${writes}
cd "$DIR"
launcher=""
command -v setsid >/dev/null 2>&1 && launcher="setsid"
$launcher nohup sh -c 'docker compose pull && docker compose up -d' > "$DIR/deploy.log" 2>&1 < /dev/null &
ips=$(hostname -I 2>/dev/null | tr -s ' ' ' ' | sed 's/ *$//' || true)
echo "${STACK_RESULT_MARKER}{\\"dir\\":\\"$DIR\\",\\"ips\\":\\"$ips\\"}"
`
}

/**
 * Change an install IN PLACE: same directory, same compose project, and so the
 * same named volumes. That is the whole point — a second install gets a new
 * project name and an empty volume, which for a CDC engine means reading the
 * table again from the beginning.
 *
 * Generated passwords are not known here (they were shown once and live only
 * in the host's `.env`), so the new `.env` is the option lines from this call
 * plus the secret lines the host already has, and a host that lost one is
 * refused before anything is rewritten. Only the operator files that were sent
 * are replaced. Nothing is pulled unless an image is missing: a configuration
 * change must not be a quiet upgrade of a floating tag.
 */
export function stackReconfigureScript(
  stack: StackDef,
  values: StackValues,
  project: string,
  inputs: Record<string, string> = {},
): string {
  const dir = stackDir(project)
  const writes = fileWrites([
    { path: 'docker-compose.yml', content: stack.compose(values, project), mode: '644' },
    ...(stack.files ?? [])
      .filter((file) => inputs[file.key] !== undefined)
      .map((file) => ({ path: file.path, content: inputs[file.key]!, mode: file.mode, owner: file.owner, untrusted: true })),
  ])
  const kept = stack.secrets.map((s) => s.env)
  const keepCheck = kept
    .map(
      (key) =>
        `grep -q '^${key}=.' "$DIR/.env" || { echo "${key} is missing from $DIR/.env — restore it there before changing this install" >&2; exit 31; }`,
    )
    .join('\n')
  // compose does not see a bind-mounted file's CONTENT change, so a replaced file needs the containers recreated
  const up = `docker compose up -d --remove-orphans${Object.keys(inputs).length > 0 ? ' --force-recreate' : ''}`
  return `set -euo pipefail
DIR=${dir}
[ -f "$DIR/.env" ] || { echo "stack directory $DIR is not on this host — there is nothing to reconfigure" >&2; exit 30; }
command -v docker >/dev/null 2>&1 || { echo "docker is not installed on this host" >&2; exit 20; }
docker compose version >/dev/null 2>&1 || { echo "the docker compose plugin is missing — install docker-compose-plugin" >&2; exit 21; }
${keepCheck}
( umask 077
  { cat <<'${HEREDOC}'
${optionEnvLines(stack, values).join('\n')}
${HEREDOC}
${kept.length > 0 ? `    grep -E '^(${kept.join('|')})=' "$DIR/.env" || true\n` : ''}  } > "$DIR/.env.next"
)
${writes}
mv "$DIR/.env.next" "$DIR/.env"
chmod 600 "$DIR/.env"
cd "$DIR"
launcher=""
command -v setsid >/dev/null 2>&1 && launcher="setsid"
$launcher nohup sh -c '${up}' > "$DIR/deploy.log" 2>&1 < /dev/null &
echo "${STACK_RESULT_MARKER}{\\"dir\\":\\"$DIR\\"}"
`
}

/** What compose says is running, plus the tail of the detached install log. */
export function stackStatusScript(project: string): string {
  const dir = stackDir(project)
  return `set -uo pipefail
DIR=${dir}
[ -d "$DIR" ] || { echo "stack directory $DIR is gone" >&2; exit 30; }
cd "$DIR"
echo ${STACK_STATUS_BEGIN}
docker compose ps --all --format json 2>/dev/null || true
echo ${STACK_STATUS_END}
tail -n 20 "$DIR/deploy.log" 2>/dev/null || true
`
}

/** `down`, optionally with the volumes, then the directory. The name is re-validated by `stackDir`. */
export function stackRemoveScript(project: string, removeVolumes: boolean): string {
  const dir = stackDir(project)
  return `set -uo pipefail
DIR=${dir}
if [ -d "$DIR" ]; then
  cd "$DIR"
  docker compose down${removeVolumes ? ' --volumes' : ''} --remove-orphans
  cd /
  rm -rf -- "$DIR"
fi
echo removed
`
}

export interface StackServiceState {
  service: string
  state: string
  health: string
  status: string
}

/**
 * `docker compose ps --format json` is one JSON array on older compose and one
 * object per line on newer. Both are read; a line that is neither is skipped.
 */
export function parseStackStatus(stdout: string): { services: StackServiceState[]; log: string } {
  const begin = stdout.indexOf(STACK_STATUS_BEGIN)
  const end = stdout.indexOf(STACK_STATUS_END)
  if (begin === -1 || end === -1) return { services: [], log: stdout.trim() }
  const body = stdout.slice(begin + STACK_STATUS_BEGIN.length, end).trim()
  const rows: Record<string, unknown>[] = []
  const push = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(push)
    else if (value && typeof value === 'object') rows.push(value as Record<string, unknown>)
  }
  try {
    push(JSON.parse(body))
  } catch {
    for (const line of body.split('\n')) {
      try {
        push(JSON.parse(line))
      } catch {
        // not a JSON line — compose printing a warning
      }
    }
  }
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  return {
    services: rows.map((row) => ({
      service: text(row.Service) || text(row.Name),
      state: text(row.State),
      health: text(row.Health),
      status: text(row.Status),
    })),
    log: stdout.slice(end + STACK_STATUS_END.length).trim(),
  }
}

export type StackInstallStatus = 'installing' | 'running' | 'degraded' | 'failed'

/**
 * One word for the whole stack. No containers yet is `installing` — the images
 * are still being pulled — unless the install log already ends in an error.
 */
export function summarizeStackStatus(services: StackServiceState[], log: string): StackInstallStatus {
  if (services.length === 0) return /\b(error|denied|no such|not found|failed)\b/i.test(log.split('\n').slice(-5).join('\n')) ? 'failed' : 'installing'
  const up = (s: StackServiceState): boolean => s.state === 'running' && (s.health === '' || s.health === 'healthy')
  if (services.every(up)) return 'running'
  if (services.some((s) => s.state === 'exited' || s.state === 'dead' || s.health === 'unhealthy')) return 'degraded'
  return 'installing'
}

/** Copy-paste option: the same files, and the commands to run them by hand. */
export function stackManualBundle(stack: StackDef, values: StackValues) {
  const project = newStackName(stack)
  const secrets = generateStackSecrets(stack)
  return {
    stack: serializeStack(stack),
    installDir: stackDir(project),
    files: stackFiles(stack, values, secrets, project),
    commands: [
      `sudo mkdir -p ${stackDir(project)} && cd ${stackDir(project)}`,
      '# save the files above into this directory (chmod 600 .env)',
      'docker compose pull',
      'docker compose up -d',
      'docker compose ps',
    ],
    endpoints: stackEndpoints(stack, values, null),
    requirements: ['Docker Engine with the compose plugin', `${stack.minMemoryMb} MB RAM or more`],
    warnings: stackWarnings(stack, values),
    nextSteps: stack.nextSteps,
  }
}

// ---- kubernetes --------------------------------------------------------------------------

/** The stack's objects for one install. Throws for a stack with no Kubernetes form. */
export function stackManifest(stack: StackDef, ctx: StackK8sContext): string {
  if (!stack.kubernetes) throw errors.badRequest('stack_target_unsupported', `${stack.name} has no Kubernetes form`)
  if (!STACK_NAME_RE.test(ctx.namespace)) throw errors.badRequest('bad_stack_name', `invalid stack name "${ctx.namespace}"`)
  return stack.kubernetes.manifest(ctx)
}

/** In-cluster addresses: the only ones a stack on Kubernetes has until somebody exposes it. */
export function stackK8sEndpoints(stack: StackDef, namespace: string): ResolvedEndpoint[] {
  return (stack.kubernetes?.endpoints ?? []).map((endpoint) => {
    const host = `${endpoint.service}.${namespace}.svc`
    const address =
      endpoint.protocol === 'http' ? `http://${host}:${endpoint.port}${endpoint.path ?? ''}` : `${host}:${endpoint.port}`
    return { label: endpoint.label, protocol: endpoint.protocol, port: endpoint.port, url: address, localUrl: address }
  })
}

const templatesOf = (stack: StackDef): Record<string, string> =>
  Object.fromEntries((stack.files ?? []).map((file) => [file.key, file.template]))

/** Copy-paste option for a cluster: the manifest, and the operator's `helm install` when one is needed. */
export function stackK8sManualBundle(stack: StackDef, values: StackValues) {
  const namespace = newStackName(stack)
  const secrets = generateStackSecrets(stack)
  const operator = stack.kubernetes?.operator
  return {
    stack: serializeStack(stack),
    installDir: namespace,
    files: [
      // the operator's own files, to fill in first: the manifest carries them encoded
      ...(stack.files ?? []).map((file) => ({ path: file.label, content: file.template, mode: '600' })),
      { path: 'stack.yaml', content: stackManifest(stack, { namespace, values, secrets, files: templatesOf(stack) }), mode: '600' },
    ],
    commands: [
      ...(operator
        ? [
            `# once per cluster — skip if ${operator.title} is already installed`,
            `helm repo add ${operator.repo.name} ${operator.repo.url}`,
            `helm install ${operator.releaseName} ${operator.repo.name}/${operator.chart} --version ${operator.version} --namespace ${operator.namespace} --create-namespace --set watchAnyNamespace=true`,
          ]
        : []),
      'kubectl apply -f stack.yaml',
      ...(stack.files ?? []).flatMap((file) => [
        `# stack.yaml carries ${file.label} as the unfilled template — edit your copy, then replace it:`,
        `kubectl create secret generic ${file.k8sSecret} -n ${namespace} --from-file=${file.label} --dry-run=client -o yaml | kubectl apply -f -`,
        `kubectl rollout restart ${file.k8sWorkload} -n ${namespace}`,
      ]),
      `kubectl get pods -n ${namespace} --watch`,
    ],
    endpoints: stackK8sEndpoints(stack, namespace),
    requirements: [
      'A Kubernetes cluster with a default StorageClass (or name one)',
      ...(operator ? [`${operator.title} ${operator.version} — cluster-admin is needed to install it`] : []),
    ],
    warnings: [],
    nextSteps: stack.kubernetes?.nextSteps ?? [],
  }
}

export interface K8sPodFact {
  name: string
  status: string
  ready: string
}

/** Pods → the same per-service reading the docker target gets from `compose ps`. */
export function stackServicesFromPods(pods: K8sPodFact[]): StackServiceState[] {
  return pods.map((pod) => {
    const [ready, total] = pod.ready.split('/').map(Number)
    const running = pod.status === 'Running'
    return {
      service: pod.name,
      state: running ? 'running' : pod.status === 'Pending' || pod.status === 'ContainerCreating' || pod.status === 'PodInitializing' ? 'starting' : 'exited',
      health: running ? (total && ready === total ? 'healthy' : 'starting') : pod.status,
      status: `${pod.status} ${pod.ready}`,
    }
  })
}

/**
 * One word for a stack on a cluster. `expected` is how many pods the stack is
 * known to end with: an operator creates them one after another, so "every pod
 * that exists is healthy" is true long before the stack is.
 */
export function summarizeK8sStatus(services: StackServiceState[], expected: number): StackInstallStatus {
  if (services.some((s) => s.state === 'exited')) return 'degraded'
  if (services.length < expected) return 'installing'
  return services.every((s) => s.state === 'running' && s.health === 'healthy') ? 'running' : 'installing'
}

/** How many pods a healthy install has — brokers, plus what the operator and the stack add beside them. */
export function expectedPods(stack: StackDef, values: StackValues): number {
  if (stack.id === 'kafka') return Number(values.brokers) + 1 // + entity operator
  if (stack.id === 'debezium') return Number(values.brokers) + 2 // + entity operator + connect
  return 1
}
