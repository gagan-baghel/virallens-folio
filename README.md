# Folio

A private reading desk for contracts, policies, manuals and reports. Upload a PDF, ask a question, and open the original page beside the quoted evidence. Choose individual PDFs, a named project, or both. Removable file and folder chips show the active sources above the conversation.

## System overview

```mermaid
flowchart LR
  Browser["Next.js UI"] --> API["Express API"]
  API -->|Hosted| PG[("Supabase Postgres + pgvector")]
  Browser -->|Signed upload| Files[("Private PDF storage")]
  Cron["Supabase Cron"] --> Worker["Vercel indexer"]
  Worker --> Files
  Worker --> PG
  API -->|Docker| Local[("SQLite + FTS5")]
  LocalWorker["Local worker"] --> Local
  API -->|AI enabled| Gemini["Gemini"]
```

## Run

From the repository root, with Docker Compose v2 installed:

```sh
docker compose up --build -d
```

Open Folio locally or use the hosted instance. The local Docker setup keeps accounts and PDFs in its named volume. Use `FOLIO_PORT=3050 docker compose up -d` to select a different host port. Stop with `docker compose down`. [Local Folio](http://localhost:3048) · [Hosted Folio](https://virallens-folio.vercel.app)

## Workspaces and sources

Create an account or choose **Try demo** to open a private workspace without a signup form. Under **Projects**, open a folder and use its **+** button to upload PDFs into it. Use the **+** next to **Standalone PDFs** for files outside a project. Each file shows its indexing state and any parsing error. The folder trash button moves its PDFs to **Standalone PDFs** and keeps the sources in saved chats.

**Sharing a test workspace.** Sign in with the same dedicated test account on each device. Everyone with that login can view, change and delete the same files and chats. Use sample documents only. Each **Try demo** visit creates an isolated workspace. Select **Save workspace** and create a login before signing out or the seven-day session expires. Unsaved demos are cleaned up after expiry. Registered workspaces have no automatic expiry. Local and hosted libraries are separate. Set `FOLIO_DEMO=0` to disable new demos.

```mermaid
flowchart LR
  Demo["Try demo"] --> Temp["Temporary workspace"]
  Temp -->|Save workspace| Account["Registered workspace"]
  Temp -->|Unsaved after seven days| Cleanup["Remove expired demo"]
  Login["Sign in on any device"] --> Account
  Account --> Library["Same PDFs, folders and chats"]
```

Open **Choose sources** above the chat. Pick individual files, one project, or a project plus extra files. A project includes its ready PDFs when you send each message. Click a chip’s × to remove it. Changing an existing conversation’s selection starts a fresh draft. **Chat history** reopens completed conversations with their original selection after refresh or sign-in. **New chat** opens an empty draft.

Select a citation to see its original page beside the conversation on a wide screen or in a dialog on a narrow screen. **Replace** keeps the current PDF and conversations available until the new version indexes successfully and **Delete** removes a source. Successful replacement and file deletion remove saved conversations that used that source, including their questions and generated text. Other conversations remain available. You can delete a chat independently through **Chat history**.

## How a question becomes a citation

### Upload and indexing

```mermaid
flowchart TD
  Upload["Up to three parallel uploads"] --> Private["Private storage"]
  Private -->|Completion or cron recovery| Queue["Versioned jobs"]
  Queue -->|At most two workers| Page{"Next page"}
  Page -->|Text| Text["Extract lines and tables"]
  Page -->|Scan or sparse text over image| OCR["OCR and preserve text layer"]
  Text --> Embed["Chunk and embed"]
  OCR --> Embed
  Embed --> Save["Checkpoint passages and progress"]
  Save -->|Time remaining| Page
  Save -->|Near deadline| Queue
  Save -->|All pages indexed| Ready["Ready for chat"]
```

**Upload.** The API issues a signed URL for one PDF in private Supabase Storage. The browser uploads up to three PDFs concurrently. A completion request records a version-bound job and wakes the indexer. Supabase Cron can reconcile uploaded files even if the browser closes before sending that request.

**Index.** Indexing requests authenticate with a Vault-backed secret. Up to two Vercel workers index different PDFs. A worker opens its assigned PDF once per invocation, checkpoints text by elapsed time or buffered size, and saves every scanned page individually. The worker uses remaining execution time and observed page cost to decide when to resume in a new invocation. PDF.js extracts positioned text and Tesseract.js handles scanned pages with the bundled English language data. Each batch saves page-bounded passages, heading paths, local MiniLM embeddings, and its checkpoint in one transaction. An interrupted job can resume when its lease expires. Repeated failures surface a Retry button.

### Retrieval and citations

```mermaid
flowchart TD
  Ask["Question + selected sources"] --> Scope["Check ownership and capture versions"]
  Scope --> Search["Decompose question and rank passages"]
  Search --> Follow["Follow identifiers across selected PDFs"]
  Follow --> Evidence{"Relevant evidence?"}
  Evidence -->|No| Abstain["Report missing evidence"]
  Evidence -->|Yes| AI{"AI enabled?"}
  AI -->|No| Local["Local excerpts"]
  AI -->|Yes| Generate["One Gemini request across PDFs"]
  Generate --> Validate{"Citations and numbers verified?"}
  Validate -->|No or request failed| Fallback["Local excerpts with fallback reason"]
  Validate -->|Yes| Save["Recheck versions and save chat"]
  Local --> Save
  Fallback --> Save
  Save --> View["Open cited page"]
```

 Folio searches each part of a compound question and follows identifiers found in matching passages. Hosted searches combine PostgreSQL full-text ranking and pgvector similarity. Docker uses SQLite full-text search with a bounded local rerank. With AI off, answers are sourced excerpts. With AI on, one Gemini request combines selected evidence from all relevant PDFs. Each generated finding cites the passages that support it. Folio checks citation IDs, numbers, and supported arithmetic, and verifies source versions again before saving. A failed Gemini call shows local excerpts and a reason. [Gemini API pricing and data use](https://ai.google.dev/gemini-api/docs/pricing)

### Replacement and deletion

```mermaid
flowchart TD
  Replace["Replace PDF"] --> Stage["Index privately while original stays available"]
  Stage -->|Failure| Keep["Keep original and chats"]
  Stage -->|Success| Swap["Publish new version atomically"]
  Swap --> Retire["Retire old passages and affected chats"]
  Delete["Delete PDF"] --> Retire
  Folder["Delete folder"] --> Move["Move PDFs to Standalone PDFs"]
  Move --> History["Keep chats and their source files"]
```

 The database invalidates affected chats and their citations in the source update transaction. A retired indexing lease cannot publish new passages. The scheduled pipeline removes obsolete objects from private storage.

## Data model

The diagram shows the main ownership and citation relationships. A saved chat records source versions in `chat_files`. Folder selection is stored separately so deleting a folder leaves the chat’s evidence intact.

```mermaid
erDiagram
  accounts ||--o{ sessions : authenticates
  accounts ||--o| demo_workspaces : marks
  accounts ||--o{ projects : owns
  accounts ||--o{ documents : owns
  projects ||--o{ project_documents : groups
  documents ||--o| project_documents : joins
  documents ||--o{ passages : contains
  documents ||--o{ index_jobs : queues
  accounts ||--o{ chats : owns
  chats ||--o{ chat_files : records
  documents ||--o{ chat_files : supplies
  chats ||--o{ turns : contains
  turns ||--o{ citations : cites
  passages ||--o{ citations : supports
```

## Production configuration

Deploy the app to a dedicated Vercel project with a connected Supabase resource. The integration supplies PostgreSQL and Storage connection settings. Apply the SQL migrations in `supabase/migrations/` in timestamp order against that resource. Set `FOLIO_INDEX_SECRET` as a Vercel secret and store the same value in Supabase Vault as `folio_index_secret`. Store the hosted `/api/internal/index` URL in Vault as `folio_index_url`. The migration creates the private bucket and the 30-second cron schedule. The cron skips function calls when the queue is empty.

Set `GEMINI_API_KEY` to expose the AI switch after credential validation. `GEMINI_MODEL` defaults to `gemini-3.5-flash-lite`. Set `FOLIO_DEMO=1` to enable private demo workspaces. For local Docker, these settings can be kept in a gitignored `.env`.

## Decisions and operating limits

- **Evidence users can audit.** Each answer includes exact retrieved text beside the generated response. This preserves figures and qualifiers and limits what an instruction embedded in a document can change. A model can still select an irrelevant quotation or omit a relevant one. Citations establish provenance. For consequential decisions, inspect the original page. Overview coverage is sampled. Calculations and exhaustive cross-document comparisons require independent verification.
- **Bounded indexing.** Hosted uploads are limited to 10 MB and 96 pages per PDF. The workspace limit is 70 MB. Scans take longer to index because each scanned page needs OCR. The local setup retains its 25 MiB and 800-page limits.
- **Private by default.** Salted scrypt hashes protect passwords. Random session tokens are stored as hashes and issued via HTTP-only, strict same-site cookies. Auth attempts, concurrent inference and page rendering are bounded. The document query uses the session owner on every access. The optional answer model receives selected passages and has no tools. Vercel uses secure cookies and PostgreSQL TLS verification. The SQL migration blocks anonymous and authenticated PostgREST access to Folio tables. Logical deletion cannot retract a screenshot or erase an external backup. The local demo includes no email delivery, account recovery or organization sharing.
- **Parser limits are visible.** Very dense text, encrypted PDFs, and unreadable scans can fail indexing. Table extraction preserves positioned columns and repeats table headers when rows span multiple passages. Merged cells and poor-quality OCR can produce incomplete passages.

## Verification

With Node 24 and the Compose application running:

```sh
npm ci
npm run build
npm test
npx playwright install chromium
npm run test:e2e
```

The unit suite covers PDF tables, OCR, source isolation, cross-document retrieval, grounded calculations, fallback, abstention, and version recovery. The local browser suite covers the demo session and question flow, project uploads, history, source replacement, and deletion. The hosted smoke test targets the production URL with `BASE_URL=https://virallens-folio.vercel.app npm run test:e2e -- cloud.spec.ts`.

The AI notes describe the prompts and an error found during verification. [AI notes](docs/AI.md)
