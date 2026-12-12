import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";

const directory = process.env.DATA_DIR || "runtime";
mkdirSync(directory, { recursive: true, mode: 0o700 });
export const db = new DatabaseSync(directory + "/folio.sqlite");
db.exec(`
  PRAGMA journal_mode=WAL;
  PRAGMA busy_timeout=5000;
  PRAGMA foreign_keys=ON;
  PRAGMA secure_delete=ON;
  CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY,email TEXT NOT NULL UNIQUE,hash TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY,owner INTEGER NOT NULL REFERENCES accounts,expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS auth_attempts(ip TEXT PRIMARY KEY,count INTEGER NOT NULL,expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS documents(
    id TEXT PRIMARY KEY,owner INTEGER NOT NULL REFERENCES accounts,name TEXT NOT NULL,version INTEGER NOT NULL,
    state TEXT NOT NULL,error TEXT, pages INTEGER NOT NULL DEFAULT 0,updated INTEGER NOT NULL,pdf BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pending_replacements(
    staged TEXT PRIMARY KEY REFERENCES documents ON DELETE CASCADE,
    target TEXT NOT NULL UNIQUE REFERENCES documents ON DELETE CASCADE,
    version INTEGER NOT NULL, CHECK(target<>staged)
  );
  CREATE TABLE IF NOT EXISTS demo_workspaces(owner INTEGER PRIMARY KEY REFERENCES accounts ON DELETE CASCADE,expires INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS library ON documents(owner,updated DESC);
  CREATE TABLE IF NOT EXISTS passages(
    id INTEGER PRIMARY KEY,doc TEXT NOT NULL REFERENCES documents ON DELETE CASCADE,page INTEGER NOT NULL,body TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,owner INTEGER NOT NULL REFERENCES accounts,name TEXT NOT NULL COLLATE NOCASE,UNIQUE(owner,name));
  CREATE TABLE IF NOT EXISTS project_documents(doc TEXT PRIMARY KEY REFERENCES documents ON DELETE CASCADE,project TEXT NOT NULL REFERENCES projects);
  CREATE INDEX IF NOT EXISTS project_members ON project_documents(project);
  CREATE TABLE IF NOT EXISTS chunk_meta(passage INTEGER PRIMARY KEY REFERENCES passages ON DELETE CASCADE,document_name TEXT NOT NULL,heading_path TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS chunk_identity AFTER INSERT ON passages BEGIN
    INSERT INTO chunk_meta SELECT NEW.id,name,'' FROM documents WHERE id=NEW.doc;
  END;
  INSERT OR IGNORE INTO chunk_meta SELECT p.id,d.name,'' FROM passages p JOIN documents d ON d.id=p.doc WHERE NOT EXISTS(SELECT 1 FROM chunk_meta m WHERE m.passage=p.id);
  CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY,owner INTEGER NOT NULL REFERENCES accounts,title TEXT NOT NULL,updated INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS chat_history ON chats(owner,updated DESC);
  CREATE TABLE IF NOT EXISTS chat_selectors(chat TEXT PRIMARY KEY REFERENCES chats ON DELETE CASCADE,project TEXT REFERENCES projects,extras TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS chat_files(chat TEXT NOT NULL REFERENCES chats ON DELETE CASCADE,doc TEXT NOT NULL REFERENCES documents ON DELETE CASCADE,version INTEGER NOT NULL,PRIMARY KEY(chat,doc));
  CREATE INDEX IF NOT EXISTS file_chats ON chat_files(doc);
  CREATE TABLE IF NOT EXISTS turns(id INTEGER PRIMARY KEY,chat TEXT NOT NULL REFERENCES chats ON DELETE CASCADE,question TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS conversation ON turns(chat,id);
  CREATE TABLE IF NOT EXISTS turn_replies(turn INTEGER PRIMARY KEY REFERENCES turns ON DELETE CASCADE,reply TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS citations(turn INTEGER NOT NULL REFERENCES turns ON DELETE CASCADE,position INTEGER NOT NULL,passage INTEGER NOT NULL REFERENCES passages ON DELETE CASCADE,summary TEXT,PRIMARY KEY(turn,position));
  CREATE TRIGGER IF NOT EXISTS replaced_chat BEFORE UPDATE OF version ON documents WHEN NEW.version<>OLD.version BEGIN
    DELETE FROM chats WHERE id IN (SELECT chat FROM chat_files WHERE doc=OLD.id);
  END;
  CREATE TRIGGER IF NOT EXISTS deleted_chat BEFORE DELETE ON documents BEGIN
    DELETE FROM chats WHERE id IN (SELECT chat FROM chat_files WHERE doc=OLD.id);
  END;
  CREATE INDEX IF NOT EXISTS source ON passages(doc,page);
  CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(body, tokenize='porter unicode61');
  INSERT INTO search(search,rank) VALUES('secure-delete',1);
  CREATE TRIGGER IF NOT EXISTS index_passage AFTER INSERT ON passages BEGIN
    INSERT INTO search(rowid,body) VALUES(new.id,new.body);
  END;
  CREATE TRIGGER IF NOT EXISTS forget_passage AFTER DELETE ON passages BEGIN
    DELETE FROM search WHERE rowid=old.id;
  END;
`);
export function atomic<T>(work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Run in the local worker, independently of the browser or a new sign-in.
export function pruneDemos(now = Date.now()) {
  atomic(() => {
    db.prepare("DELETE FROM sessions WHERE expires<=?").run(now);
    db.prepare("DELETE FROM auth_attempts WHERE expires<=?").run(now);
    const expired = db
      .prepare(
        `SELECT owner FROM demo_workspaces d WHERE expires<=?
      AND NOT EXISTS(SELECT 1 FROM sessions s WHERE s.owner=d.owner) LIMIT 50`,
      )
      .all(now);
    for (const { owner } of expired) {
      db.prepare("DELETE FROM chats WHERE owner=?").run(owner);
      db.prepare("DELETE FROM documents WHERE owner=?").run(owner);
      db.prepare("DELETE FROM projects WHERE owner=?").run(owner);
      db.prepare("DELETE FROM accounts WHERE id=?").run(owner);
    }
  });
}
