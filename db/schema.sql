CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clusters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cluster_items (
  cluster_id INTEGER NOT NULL,
  feedback_id INTEGER NOT NULL,
  PRIMARY KEY (cluster_id, feedback_id)
);

CREATE TABLE IF NOT EXISTS feedback_embeddings (
  feedback_id INTEGER PRIMARY KEY,
  embedding_json TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (feedback_id) REFERENCES feedback(id) ON DELETE CASCADE
);


