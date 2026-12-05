# AgentFlow — Complete Project and Viva Guide

This guide explains the project in presentation-ready language, then maps
those explanations to the code. It is based on the current source tree and
the current README, not on an earlier implementation plan.

> **Before the viva:** run the relevant checks on the exact branch and build
> you will present. Some older notes in `doc/VIVA.md`, `implementation.md`,
> and the README describe different snapshots. Do not quote old test counts
> or claim a feature works solely because a plan says it should.

## 1. Project in one minute

**AgentFlow is a visual platform for designing and running AI workflows.**
Instead of writing a separate backend pipeline for every AI task, a user
connects steps on a canvas. A workflow can accept input, call an AI model,
search uploaded files, call an external API, branch on a condition, and
return an output. The same platform also supports multi-agent runs, saved
credentials, integrations, run history, and item-based automation.

The application is built with Next.js App Router, React, TypeScript,
React Flow, MongoDB, Transformers.js, and selectable LLM providers. The
browser owns the interactive canvas; Next.js API handlers validate requests,
enforce user boundaries, access MongoDB, and run workflow logic.

**Short answer for “What problem does it solve?”**

> AgentFlow reduces the coding needed to assemble AI automations. It gives
> users a visual workflow editor, reusable execution engine, document
> retrieval, and multi-agent coordination in one application.

## 2. What the system does

### Main capabilities

1. **Visual workflow creation:** build and edit connected steps on a
   React Flow canvas.
2. **AI-assisted editing:** the in-canvas assistant translates recognized
   instructions into explicit graph edits. Its intent engine is
   deterministic; it does not ask an LLM to invent graph edits.
3. **Workflow execution:** run the graph and inspect a trace containing
   step outcomes, duration, provider/model, errors, and retrieval sources.
4. **Document Q&A:** ingest supported documents, retrieve relevant chunks,
   and ground answers in those sources.
5. **Agent management:** create agents, configure model/provider settings,
   and save workflow graphs to agents.
6. **Multi-agent orchestration:** run tasks sequentially, in parallel, under
   supervisor planning, or in team/chat modes.
7. **Automation nodes:** process arrays of items and connect workflow,
   trigger, wait, merge, HTTP, and integration steps.
8. **Supporting product features:** authentication, workspace settings,
   encrypted credentials, integrations, teams, approvals, analytics, and
   Stripe billing.

### Important distinction: guest and account features

The application allows visitors to try the builder and sandbox as guests.
That does **not** make a guest the owner of a server-side account. API
handlers that access or change a user's saved data require a valid session.
Guest-safe read paths can return empty state; login-only operations respond
with `401` and the message “Log in to use this part.”

Do not describe every account flow as available to every guest. Describe
what the current deployment and current code allow, and verify any sign-up,
email, OAuth, or billing demo in advance.

## 3. Technology choices and how to defend them

| Technology | Use in AgentFlow | Viva explanation |
| --- | --- | --- |
| Next.js App Router | Pages and server-side API handlers | One framework provides the React application and server endpoints. |
| TypeScript | UI, API contracts, execution and database code | Static types make changes across graph and request data easier to check. |
| React / React Flow | Interactive workflow canvas | React Flow provides node/edge editing and canvas interactions. |
| Tailwind CSS | UI styling | Utility classes keep styling close to components. |
| MongoDB native driver | Users, agents, workflows, runs, RAG and related records | The data includes nested workflow graphs and run records; MongoDB stores these documents directly. |
| MongoDB Atlas Vector Search | Approximate-nearest-neighbour retrieval | It searches embedded document chunks using vector similarity and user/document filters. |
| Transformers.js | Text embeddings | The embedding model runs inside the application; the configured model produces 384-dimensional vectors. |
| OpenAI-compatible provider clients / provider adapters | LLM inference | The application can try configured providers and record which provider/model answered. |
| Zod and TypeScript guards | Request and data validation | External input is checked at the boundary before it drives execution. |
| Stripe | Subscription checkout and webhook integration | Payment work is routed through Stripe; do not claim other payment rails. |
| ESLint and TypeScript compiler | Static checks | They catch code-quality and type issues before runtime. |

`zustand` and `three` appear in the dependency manifest, but the README
states that application state is plain React state and that no Three.js
background is imported in this source tree. Do not claim a package is an
active feature just because it is installed.

## 4. Repository map

```text
src/
  app/                 Next.js pages and API handler modules
  components/          Shared layouts and UI components
  lib/
    api/               API dispatch and error response helpers
    auth/              Session and JWT verification
    mongo/             Mongo connection, collection types and indexes
    workflow/          Graph planning, validation, execution and traces
    nodes/             Automation node registry, schemas and executors
    orchestration/     Multi-agent run, scheduling, plans and context
    rag/               Chunking, embeddings, grounding and vector search
    integrations/      Provider definitions, adapters and transport
    credentials/       Credential storage
    analytics/         Run summaries and status/statistics helpers
    billing/           Plans, entitlements and metering
  proxy.ts             Guest-friendly page pass-through and asset caching
  utils/mailer.ts      Mail transport utility

tests/                 Unit, contract and end-to-end-oriented suites
doc/                   Setup, policy, migration and project notes
public/                Images, logos, fonts and integration icons
```

### Frontend pages

The principal pages in `src/app` include:

- `/` — landing page.
- `/workflow-builder` — canvas editor and assistant.
- `/testing-sandbox` — test conversations and workflow execution.
- `/dashboard` — dashboard and feature areas:
  - agents and agent creation
  - RAG/document management
  - analytics
  - approvals
  - billing and payment
  - credentials
  - deployment
  - orchestration
  - profile, settings, and templates
- `/teams` and `/teams/[teamId]` — team views.
- `/templates`, `/form/[workflowId]`, and other informational/account pages.

The Next.js App Router maps folders to URLs. A `page.tsx` renders a page;
components provide reusable UI; client components handle interactions and
call the server APIs. The builder keeps the active graph in browser-side
React state while editing, then passes graph/input data to the execution
path.

## 5. Backend entry and API routing

### The single API route entry

The current API entry file is
`src/app/api/[[...path]]/route.ts`. It accepts API paths and dispatches to
domain handler modules. Examples include:

- `/api/agents/...` → agent dispatch
- `/api/auth/...` → authentication dispatch
- `/api/rag/...` → RAG dispatch
- `/api/orchestrate/...` → orchestration handler
- `/api/runs/...` and `/api/approvals/...` → run and approval handlers
- `/api/execute` and `/api/execute/stream` → workflow execution handlers
- `/api/credentials`, `/api/integrations`, `/api/teams`, `/api/analytics`,
  `/api/billing`, `/api/knowledge`, `/api/memory`, `/api/templates`, and
  other registered endpoints → their corresponding handlers

This keeps routing code centralized while the actual business logic remains
split into domain modules. The dispatcher returns JSON `404` for an
unregistered path and `405` when a registered handler does not support the
requested method. Domain handlers retain their own error handling; the
top-level route does not hide every failure behind a generic success-shaped
response.

**Design reason:** the source comments explain that this catch-all replaced
many route files to stay within the Vercel function budget while keeping
public URLs stable. The route table also makes it possible to review method
and path routing in one place.

> **Documentation mismatch:** the README and older notes contain different
> counts of API route files/functions. The current source has the optional
> catch-all entry described above. If asked for a count, inspect the current
> deployment output rather than quoting an older README number.

### Typical request path

```text
Browser interaction
  → fetch() to a public /api/... URL
  → Next.js optional catch-all route
  → path + HTTP method dispatch
  → domain handler
  → validate input and identify caller
  → enforce ownership/permission/rate limits as applicable
  → call workflow / RAG / orchestration / persistence logic
  → return JSON or a stream
  → UI renders result, errors and trace
```

## 6. Workflow graph and execution

### Graph model

A workflow consists of nodes and edges. A node has an identifier, a type,
position, and configuration; an edge connects a source node to a target
node. The builder's six legacy node types are:

| Node | Purpose |
| --- | --- |
| `Input` / persisted `trigger` | Entry point for the user's input or trigger data. |
| `LLM Node` / persisted `llm` | Calls a language model with configured instructions. |
| `RAG Node` / persisted `rag` | Retrieves relevant content from uploaded files. |
| `API Node` / persisted `api` | Makes an HTTP/API request. |
| `Condition` / persisted `condition` | Chooses a branch based on a supported condition. |
| `Output` / persisted `output` | Produces the final result. |

The canvas also understands registry nodes for item-based automation. A
registry node stores its machine type in `data.nodeType`; this prevents a
node such as a Webhook or Set node from being incorrectly saved as a legacy
LLM node.

### Assistant editing

`src/lib/workflow/kimiEngine.ts` contains the deterministic graph-edit
engine. It receives the actual canvas nodes/edges and plans concrete
actions. It resolves references against the visible graph and can explain
when a reference is missing or ambiguous rather than guessing an ID.

This approach is defendable because graph mutations should be predictable:
the assistant's accepted command produces an auditable edit, and unknown
requests do not silently create arbitrary nodes. It is not the LLM that
executes the workflow.

### Validation and branching

The graph is checked before unsafe execution. Condition expressions use a
supported grammar and comparators; they are not evaluated as arbitrary
JavaScript. Branch selection is shared so the ordinary executor and
orchestrator do not disagree about which outgoing edge to follow.

A condition is control flow, not replacement data: it selects the `true` or
`false` edge while downstream steps retain the workflow's actual data.
Unselected branch nodes are skipped.

### Execution engine

The shared workflow entry point is `src/lib/workflow/runWorkflow.ts`.
`src/lib/workflow/executor.ts` handles the legacy graph path, and
`src/lib/workflow/itemExecutor.ts` handles graphs that use the item-node
registry. The common run entry point avoids having the builder, public API,
triggers, and other callers interpret the same graph with unrelated rules.

High-level execution:

1. Resolve the agent and graph; reject an invalid or unavailable agent.
2. Select the workflow snapshot. An active deployed agent uses its
   `deployedWorkflow`; otherwise the saved workflow is used.
3. Validate the graph and condition syntax.
4. Choose the executor based on the graph's node types.
5. Start from the entry/trigger node and follow connected edges.
6. Pass state, previous results, credentials, history, and run options to
   nodes as appropriate.
7. Record step outcomes and the final run.
8. Return output and trace information to the caller.

The trace records node name/type, success/failure/skipped status, duration,
summary and optional error detail. Provider attempts can include provider,
model, failure status and only the last four key characters; the key itself
must never appear in traces.

### Live execution stream

The builder can use `/api/execute/stream` for per-step events. The server
emits step-started, step-done, or step-failed events; the UI can update
while execution is underway instead of waiting for one final response.
`POST /api/execute` remains the non-streaming execution endpoint.

### Item-based automation

The item executor represents input/output as arrays of items. An item can
carry JSON, binary data, paired-item metadata, errors, and other metadata.
This supports common automation patterns such as Set, Code, If, Switch,
Merge, Split In Batches, Wait, Execute Workflow, HTTP Request, Webhook,
Schedule, and integration steps.

Expressions such as `{{ $json.field }}` are evaluated by the project
expression engine; they are not executed as arbitrary source code. Workflow
variables are stored with the workflow. Queue mode requiring Redis/workers
is out of scope; execution runs within the available server request budget,
with durable wait/resume support for Wait nodes.

## 7. AI providers and inference

`src/lib/llm.ts` centralizes provider access. Provider presets and supported
models are defined in the provider registry. The configured chain includes
OpenRouter, NVIDIA, Hugging Face, Moonshot, Google, OpenAI, Groq, Anthropic,
and Cohere; a provider without a configured key is skipped. Custom
OpenAI-compatible endpoints can be used through an agent key and base URL.
Anthropic uses its native Messages API format.

For a run, a caller-supplied key can take precedence over a key saved on the
agent, stored user keys, or environment configuration. A model pin is
checked against the provider that can serve it. Failure records identify the
provider/model attempt without exposing the API key.

**Defendable design choices**

- Centralizing provider calls avoids duplicating endpoint and fallback
  logic in RAG, execution, and generation handlers.
- A timeout/deadline bounds slow provider calls.
- Provider/model metadata makes a run trace explainable.
- Missing providers should produce an explicit failure, not a fabricated
  answer.
- Never put a real provider key in source control, client code, logs, or a
  presentation screenshot.

## 8. RAG: document ingestion and grounded answers

RAG means **retrieval-augmented generation**: retrieve relevant document
passages first, then provide those passages to the model as evidence.

### Ingestion path

```text
Upload PDF / TXT / MD
  → extract text
  → split into overlapping chunks
  → generate an embedding per chunk
  → save document/chunks in MongoDB
  → query chunks later using vector similarity
```

`src/lib/rag/chunker.ts` defaults to chunks of 500 characters with 50
characters of overlap. The overlap helps preserve meaning near chunk
boundaries. Sentence/line/space boundaries are preferred when possible.
`src/lib/rag/embeddings.ts` uses Transformers.js and
`Xenova/all-MiniLM-L6-v2`, producing 384-dimensional vectors.

### Retrieval and answer path

```text
Question
  → embed question
  → search user's chunks (Atlas vector index, or exact cosine fallback)
  → filter/limit relevant results
  → include evidence in the answer prompt
  → return answer with source metadata
```

The vector index is named `agentflow_vector_index` on `rag_chunks`, with
the `embedding` vector field and user/document filters. If Atlas vector
search is unavailable or the index is still building, the code can use an
exact cosine scan; that is slower but remains a retrieval path.

Grounding rules prevent an answer from pretending to cite a source when
there are no relevant documents. The workflow run reports source information
and whether the answer was grounded. A good viva demonstration should upload
a document first and ask a question that can be answered from it.

**Why use embeddings?** Keyword search depends on exact word overlap.
Embeddings represent semantic similarity, so differently worded questions
can retrieve related passages. Vector similarity is a retrieval signal, not
proof that a passage contains the answer; grounding and refusal behavior
remain important.

## 9. Multi-agent orchestration

The orchestrator in `src/lib/orchestration/orchestrator.ts` composes task
management, dependency ordering, shared context, messages, evaluation,
supervisor planning, and scheduling.

### Modes

- **Sequential:** tasks execute one after another in dependency order.
- **Parallel:** independent tasks can run concurrently with bounded
  concurrency; dependent tasks wait for prerequisites.
- **Supervisor:** a supervisor produces a structured plan, validates it,
  and then executes the plan.
- **Team:** agents work through a turn-taking team conversation.
- **Chat:** two agents can discuss a request with a turn and time budget.

### Run lifecycle

```text
Request
  → authenticate + authorize + validate
  → check agent ownership and run budget
  → resolve workflow nodes / participating agents
  → create run and tasks
  → schedule tasks according to mode and dependencies
  → execute node/agent work
  → write messages, shared context and events
  → evaluate output / retry or recover when configured
  → pause for approval where required
  → persist result and expose run trace
```

Task records, messages, shared context, events, evaluations and approval
requests make the run inspectable. Sequential and parallel runs have
dependency-aware behavior; parallel execution has concurrency and duration
limits. Supervisor plans are validated before execution rather than trusted
as arbitrary model output.

### Critic, recovery, and approval

Evaluation can check properties such as accuracy, relevance, completeness,
and groundedness. The evaluator can decide whether to retry with feedback or
use a configured fallback. Approval-required output can pause a run until a
human decision is recorded. Rejection must not silently allow the rejected
output to continue downstream.

For a demo, verify the current `tests/phase3` result and approval endpoints
on the exact branch. Older `doc/VIVA.md`, `TODO.md`, and
`implementation.md` notes may refer to a previous stage of this work.

## 10. Data storage and main collections

MongoDB is accessed through the native driver in `src/lib/mongo/mongo.ts`.
`getDb()` connects lazily, caches the connected client/database within the
runtime, and uses `MONGODB_DB` or the default database name `agentflow`.

Important collections used by the source include:

| Collection | Purpose |
| --- | --- |
| `users` | Account identity, password hash, verification/profile and subscription fields. |
| `agents` | Agent configuration, status, saved workflow and deployed snapshot. |
| `workflow_runs` | Execution/orchestration run state and results. |
| `rag_documents` / `rag_chunks` | Uploaded document metadata and chunk text/embeddings. |
| `agent_tasks` | Work units assigned during multi-agent runs. |
| `agent_messages` | Structured agent-to-agent messages. |
| `shared_contexts` | Shared per-run intermediate context. |
| `execution_events` | Timeline/event data for monitoring runs. |
| `agent_evaluations` | Critic/evaluation results. |
| `approval_requests` | Human decisions associated with workflow runs/tasks. |
| `workspace_settings` | Workspace permissions and execution budgets. |
| `api_keys` | Hashed personal execution keys and related records. |
| `credentials` | Encrypted integration credentials. |

Collection indexes are managed in `src/lib/mongo/indices.ts`. Unique and
compound indexes support lookup, ownership scoping, run timelines, and
duplicate prevention. MongoDB records generally carry a `userId`; queries
must scope to the authenticated user to prevent cross-account access.

## 11. Authentication, authorization, and security

### Sessions

The application uses a signed JWT session cookie. Passwords are stored as
password hashes using bcryptjs, not plaintext. The proxy uses WebCrypto for
edge-compatible signature verification, while Node API handlers use the
shared JWT/session utilities and enforce their own authentication.

The proxy currently does not block guest page access; it clears an invalid
session cookie and allows the page request through. This is not permission
to access private API data: protected handlers still require a valid session
and scope database operations to the caller.

### Access controls

- `requireAuth()` is used for operations that need a signed-in user.
- `getOptionalAuth()` lets selected read paths distinguish guest, valid
  session, and invalid session.
- Ownership checks include the caller's `userId`.
- Workspace permissions and execution budgets are checked by shared
  helpers.
- Rate limiting applies to sensitive or expensive operations.
- Workflow expressions and condition rules use constrained evaluators.
- Server-side credentials and provider secrets are encrypted or hashed
  according to their purpose.

Personal API keys are verified by hash rather than stored as reusable
plaintext. Provider credentials use AES-256-GCM in the credential/key
storage paths. For security questions, explain both the protection and its
boundary: a secret must still exist briefly in memory to make an outbound
provider request.

### Execution budgets

Default orchestration limits in `src/lib/permissions.ts` include a maximum
number of runs per hour, maximum run duration, maximum tasks per run, and
maximum messages per run. Settings can override supported budget values.
The system should fail closed when it cannot verify a permission or
ownership check.

## 12. Integrations, credentials, billing, and analytics

### Integrations

Integration definitions, validation, transport, and adapters live under
`src/lib/integrations`. The node registry connects integration nodes to
their executors. Credentials are stored separately and encrypted; listing
credentials should not reveal secret fields. Credential testing makes an
actual request rather than returning a fake success.

### Billing

The billing code lives in `src/lib/billing`; Stripe routing is handled by
the payments area and `src/lib/stripe.ts`. The Stripe client is initialized
lazily. The documented plans are Free, Pro, and Enterprise/contact sales.
Stripe test keys should be used for a demo. Configure the application
domain for correct checkout return URLs. Do not claim support for
JazzCash/EasyPaisa or other payment processors unless the source has
actually added them.

### Analytics

Analytics are based on stored run history and status/statistics helpers.
The UI can show totals, successes/failures, duration, and recent activity.
When defending a metric, explain which run records it counts and the status
mapping used. Never quote a dashboard total as proof of usage without
checking the current query/status rules.

## 13. Environment and local setup

### Prerequisites

- Node.js 20.9 or newer (Next.js 16 requirement noted in the README).
- npm.
- MongoDB connection string.
- Atlas Vector Search for the ANN index path; local MongoDB alone does not
  provide Atlas vector search.
- At least one configured inference key for actual model execution.

### Setup

```powershell
git clone https://github.com/SP23-BSE-106/FYPAGENTFLOW.git
cd FYPAGENTFLOW
npm ci
npm run dev
```

Create a local `.env.local` file with the values needed for your own
environment. Common variable names include:

- `MONGODB_URI`, optional `MONGODB_DB`
- `JWT_SECRET`, optional `ENCRYPTION_KEY`
- provider keys such as `OPENROUTER_API_KEY`, `NVIDIA_API_KEY`,
  `HF_TOKEN`, `MOONSHOT_API_KEY`, `GOOGLE_API_KEY`, or others supported by
  the provider registry
- optional SMTP/Mailtrap settings for mail
- optional Google OAuth settings
- Stripe test keys and `DOMAIN` for checkout demonstrations

Use placeholders in notes and presentations. Never copy a real `.env.local`
value into the repository, a slide, or a chat message.

Open `http://localhost:3000` after starting the development server. Some
features require external services even when the Next.js app starts
successfully. A successful local page load does not prove that MongoDB,
Atlas vector search, email, Stripe, or an inference provider is configured.

## 14. Tests and verification

The repository defines targeted scripts in `package.json`. Run the smallest
suite relevant to the feature, then run broader checks if the change
requires it.

```powershell
npm run build
npm run lint
npm run test:workflow
npm run test:phase0
npm run test:phase1
npm run test:phase2
npm run test:phase3
npm run test:hardening
npm run test:teamview
npm run test:team
npm run test:n8n
npm test
```

Examples of what these suites cover (confirm the current test files before
quoting exact coverage):

- `test:workflow` — deterministic graph edits, node creation/connection,
  cycle avoidance and assistant reply behavior.
- `test:hardening` — scheduler and production-hardening behavior.
- `test:phase0` through `test:phase3` — progressively broader security,
  workflow, orchestration, and contract cases.
- `test:team` / `test:teamview` — team execution and view behavior.
- `test:n8n` — item-flow automation paths.
- `test:e2e` — opt-in deployment/API smoke test; requires its configured
  URL and test identity, so missing configuration is not a successful E2E
  pass.

When presenting results, say exactly which command was run, on which
revision, and whether it passed. A typecheck/build, a unit test, a contract
test, and a live integration test prove different things.

## 15. Limitations and honest demo preparation

Before the presentation:

1. Run `npm run build` and the feature-specific suites on the demo branch.
2. Confirm MongoDB connectivity and the Atlas vector index state.
3. Confirm at least one inference provider key works with the selected
   model.
4. Upload a small test document and verify its chunks/retrieval before
   showing RAG.
5. Use Stripe test mode only; check the configured return domain.
6. Pre-create the agents, workflow, credentials, and documents needed for
   the demo.
7. Test guest behavior separately from login-only features.
8. Keep a prepared fallback recording or screenshots in case an external
   provider is unavailable.
9. Do not expose environment variables, API keys, session cookies, or
   personally identifying test data.
10. Do not claim an external integration is live until you have tested its
    actual credential and request path.

## 16. Viva questions and defendable answers

### “What is the architecture?”

> It is a Next.js full-stack application. The React frontend builds and
> edits graphs; the API layer dispatches requests to domain handlers; shared
> TypeScript modules validate and execute workflows; MongoDB persists users,
> agents, runs, documents, and orchestration data.

### “Why did you use a visual workflow?”

> It makes the control flow visible and lets users assemble reusable
> operations without implementing every pipeline as a custom backend.
> Nodes express work and edges express dependencies/branch paths.

### “How does a workflow run?”

> The request reaches the execution API, the server resolves the correct
> agent graph and validates it, then the shared run entry point selects the
> legacy or item executor. Nodes run in graph order, results are passed
> forward, and a trace and run record are returned.

### “How do you stop invalid conditions from executing code?”

> Conditions are parsed against a restricted grammar and supported
> comparators. They are evaluated as data/control flow, not passed to
> `eval` or executed as arbitrary JavaScript.

### “What is RAG?”

> RAG retrieves relevant document chunks and supplies them as evidence to
> the model. AgentFlow chunks uploaded text, embeds it, stores vectors, and
> searches for relevant chunks before generating a grounded answer.

### “Why use vector search instead of keyword search?”

> Semantic embeddings can retrieve related meaning even when the question
> uses different words from the document. Similarity is only a retrieval
> signal, so the answer still needs grounding and source-aware behavior.

### “What happens if Atlas vector search is unavailable?”

> The vector store has an exact cosine-search fallback for environments
> where the Atlas search index is unavailable or not ready. That fallback is
> slower; it is not equivalent in performance to indexed ANN search.

### “How do multiple agents coordinate?”

> The orchestrator resolves tasks and dependencies, assigns agents,
> executes sequentially or with bounded parallelism, and persists task
> status, messages, shared context, events, evaluations, and approvals.
> Supervisor mode creates and validates a plan before running it.

### “How do you secure user data?”

> API handlers verify sessions when needed, scope queries by `userId`, check
> ownership and permissions, and apply limits to sensitive/expensive paths.
> Passwords are hashed; API keys are hashed for comparison; stored provider
> and integration secrets are encrypted.

### “Why MongoDB?”

> Workflow graphs and execution records are naturally document-shaped.
> MongoDB stores those nested records without flattening every graph node
> into relational tables, while indexes support the queries used by runs
> and user ownership.

### “How do you handle provider failure?”

> The inference layer tries configured providers under time limits and
> records attempted provider/model metadata. If no provider can answer, the
> application reports an explicit failure instead of returning a fake
> successful answer.

### “How is the project tested?”

> It has separate build/lint, unit, hardening, phase/contract, team, and
> automation suites. I report the exact command and revision, because a
> passing unit test does not prove that a live provider or database is
> working.

### “What would you improve next?”

> I would prioritize reliable end-to-end tests across the full
> create–configure–execute–inspect lifecycle, production observability and
> cost controls, and clearer versioned contracts for workflow nodes and
> provider integrations.

## 17. Useful source files to open during Q&A

| Topic | Source |
| --- | --- |
| Project overview and setup | `README.md` |
| Page routing | `src/app/**/page.tsx` |
| API path dispatch | `src/app/api/[[...path]]/route.ts` |
| Shared route dispatcher | `src/lib/api/routeDispatch.ts` |
| Guest/session behavior | `src/proxy.ts`, `src/lib/auth/session.ts` |
| MongoDB connection | `src/lib/mongo/mongo.ts` |
| Graph assistant/catalog | `src/lib/workflow/kimiEngine.ts` |
| Legacy workflow executor | `src/lib/workflow/executor.ts` |
| Shared workflow entry point | `src/lib/workflow/runWorkflow.ts` |
| Item workflow executor | `src/lib/workflow/itemExecutor.ts` |
| Node registry and executors | `src/lib/nodes/` |
| LLM provider routing | `src/lib/llm.ts`, `src/lib/llmProviders.ts` |
| Chunking, embeddings, vector search | `src/lib/rag/` |
| Multi-agent orchestration | `src/lib/orchestration/orchestrator.ts` |
| Permissions and budgets | `src/lib/permissions.ts` |
| MongoDB indexes | `src/lib/mongo/indices.ts` |
| Build and test commands | `package.json` |

## 18. Final presentation checklist

- [ ] Explain the problem and give the one-minute project pitch.
- [ ] Show the canvas, then explain nodes, edges, validation, and branching.
- [ ] Execute a simple workflow and point out its real trace.
- [ ] Demonstrate RAG only after uploading and checking a source document.
- [ ] Explain one orchestration mode and show the run/task/event records.
- [ ] Explain authentication and ownership boundaries without showing
      secrets.
- [ ] Quote only test results you personally ran on the presentation build.
- [ ] Clearly separate implemented behavior from planned or unverified work.
