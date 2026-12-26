'use strict';

const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const { readFileSync, writeFileSync, renameSync, rmSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');

// Versioned envelope: authenticated header, 96-bit nonce, 128-bit tag, ciphertext.
const HEADER = Buffer.from('KTG1');
const IV_SIZE = 12;
const TAG_SIZE = 16;
const TAG_OFFSET = HEADER.length + IV_SIZE;
const DATA_OFFSET = TAG_OFFSET + TAG_SIZE;

function restore(db, key, file) {
  let snapshot;
  try {
    snapshot = readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  let bytes;
  try {
    if (snapshot.length <= DATA_OFFSET || !snapshot.subarray(0, HEADER.length).equals(HEADER)) {
      throw new Error('Unknown format');
    }
    const iv = snapshot.subarray(HEADER.length, TAG_OFFSET);
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_SIZE });
    decipher.setAAD(HEADER);
    decipher.setAuthTag(snapshot.subarray(TAG_OFFSET, DATA_OFFSET));
    bytes = decipher.update(snapshot.subarray(DATA_OFFSET));
    decipher.final(); // Authenticate before passing any bytes to SQLite.
    db.deserialize(bytes);
    return true;
  } catch {
    throw new Error('Cannot open Telegram state. Check TELEGRAM_STORAGE_KEY and the encrypted file.');
  } finally {
    bytes?.fill(0);
  }
}

function checkpoint(db, key, file) {
  const iv = randomBytes(IV_SIZE);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_SIZE });
  cipher.setAAD(HEADER);
  const bytes = db.serialize();
  const temp = file + '.' + iv.toString('hex') + '.tmp';
  try {
    const encrypted = cipher.update(bytes);
    const tail = cipher.final();
    const snapshot = Buffer.concat([HEADER, iv, cipher.getAuthTag(), encrypted, tail]);
    // Keep the last good snapshot until the new ciphertext is fully flushed.
    writeFileSync(temp, snapshot, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, file);
  } catch (error) {
    if (error.code !== 'EEXIST') rmSync(temp, { force: true });
    throw error;
  } finally {
    bytes.fill(0);
  }
}

class TelegramState {
  #file;
  #key;
  #saved;
  #withdrawing = false;

  constructor(file, key) {
    if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key) ||
        Buffer.from(key, 'base64').toString('base64') !== key) {
      throw new Error('TELEGRAM_STORAGE_KEY must be 32 random bytes encoded as base64.');
    }
    this.#file = file;
    this.#key = Buffer.from(key, 'base64');
    this.db = new DatabaseSync(':memory:');
    try {
      if (!this.db.serialize || !this.db.deserialize) throw new Error('Telegram storage needs Node.js 24.24 or newer.');
      this.db.exec('PRAGMA temp_store = MEMORY');
      if (restore(this.db, this.#key, file)) this.#saved = this.#revision();
      this.db.exec(`
        PRAGMA auto_vacuum = FULL;
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS telegram_consent (
          room TEXT NOT NULL, userId TEXT NOT NULL, PRIMARY KEY(room, userId)
        ) WITHOUT ROWID;
      `);
    } catch (error) {
      this.#key.fill(0);
      this.db.close();
      throw error;
    }
  }

  #revision() {
    // total_changes() tracks writes, while schema_version also catches DDL.
    return this.db.prepare("SELECT total_changes() || '/' || schema_version AS v FROM pragma_schema_version").get().v;
  }

  has(msg) {
    return Boolean(this.db.prepare('SELECT 1 FROM telegram_consent WHERE room = ? AND userId = ?')
      .get(msg.roomId, msg.author.id));
  }

  grant(msg) {
    const result = this.db.prepare('INSERT OR IGNORE INTO telegram_consent VALUES (?, ?)')
      .run(msg.roomId, msg.author.id);
    try {
      this.flush();
    } catch (error) {
      // Do not enable a new participant if durable consent could not be saved.
      if (result.changes) this.db.prepare('DELETE FROM telegram_consent WHERE room = ? AND userId = ?')
        .run(msg.roomId, msg.author.id);
      throw error;
    }
  }

  revoke(msg) {
    this.db.prepare('DELETE FROM telegram_consent WHERE room = ? AND userId = ?')
      .run(msg.roomId, msg.author.id);
    this.flush();
  }

  // Keep consent and the shared memory/plan tables in one encrypted snapshot.
  // Their normal flush callbacks must not publish a partial withdrawal.
  withdraw(msg, cleanup) {
    this.db.exec('BEGIN IMMEDIATE');
    this.#withdrawing = true;
    try {
      if (cleanup()?.then) throw new TypeError('Telegram withdrawal cleanup must be synchronous.');
      this.revoke(msg);
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.#withdrawing = false;
    }
    // On a disk error, keep the in-memory withdrawal effective and retryable.
    this.flush();
  }

  flush() {
    if (this.#withdrawing) return false;
    if (this.db.isTransaction) throw new Error('Finish the Telegram state transaction before saving.');
    const current = this.#revision();
    if (current === this.#saved) return false;
    checkpoint(this.db, this.#key, this.#file);
    this.#saved = current;
    return true;
  }

  close() {
    if (!this.db.isOpen) return;
    try {
      this.flush();
    } finally {
      this.db.close();
      this.#key.fill(0);
    }
  }
}

module.exports = { TelegramState };
