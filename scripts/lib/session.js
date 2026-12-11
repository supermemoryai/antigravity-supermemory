const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { TRACKER_DIR } = require('./paths');
const { atomicWriteJson } = require('./session-state');
const { getCursor } = require('./transcript');

const HEAD_BYTES = 4096;

const sha256 = (value) =>
  crypto.createHash('sha256').update(value).digest('hex');

// Keyed by destination too, so a send accepted by one backend or namespace never hides history from another.
function cursorFile(conversationId, destination) {
  return path.join(
    TRACKER_DIR,
    `${sha256(conversationId)}.${sha256(destination).slice(0, 16)}.session.json`,
  );
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function startsTurn(step) {
  return (
    String(step?.type ?? '').replace(/^CORTEX_STEP_TYPE_/, '') ===
      'USER_INPUT' &&
    String(step?.source ?? '').replace(/^CORTEX_STEP_SOURCE_/, '') ===
      'USER_EXPLICIT'
  );
}

// Without a cursor, start after the step the legacy tracker saved, or at the latest turn, so history from before this version is never uploaded.
function bootstrapOffset(fd, size, conversationId) {
  if (size === 0) return 0;
  const buffer = Buffer.alloc(size);
  fs.readSync(fd, buffer, 0, size, 0);
  const lastStepIndex = getCursor(conversationId)?.lastStepIndex;
  let afterLegacy = null;
  let latestTurn = 0;
  let start = 0;
  while (start < size) {
    const newline = buffer.indexOf(0x0a, start);
    if (newline === -1) break;
    const step = parseLine(buffer.toString('utf8', start, newline));
    if (
      Number.isInteger(lastStepIndex) &&
      Number.isInteger(step?.step_index) &&
      step.step_index <= lastStepIndex
    )
      afterLegacy = newline + 1;
    if (startsTurn(step)) latestTurn = start;
    start = newline + 1;
  }
  return afterLegacy ?? latestTurn;
}

function hashPrefix(fd, length) {
  if (length <= 0) return '';
  const buffer = Buffer.alloc(length);
  const read = fs.readSync(fd, buffer, 0, length, 0);
  return sha256(buffer.subarray(0, read));
}

function readCursor(fd, size, conversationId, destination) {
  const file = cursorFile(conversationId, destination);
  try {
    const cursor = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      Number.isSafeInteger(cursor?.offset) &&
      Number.isSafeInteger(cursor?.generation)
    ) {
      return {
        offset: cursor.offset,
        generation: cursor.generation,
        headHash: typeof cursor.headHash === 'string' ? cursor.headHash : '',
      };
    }
  } catch {}
  const offset = bootstrapOffset(fd, size, conversationId);
  const cursor = {
    offset,
    generation: 0,
    headHash: hashPrefix(fd, Math.min(HEAD_BYTES, offset)),
  };
  atomicWriteJson(file, cursor);
  return cursor;
}

function readRawDelta(transcriptPath, conversationId, destination = '') {
  if (!fs.existsSync(transcriptPath)) return null;
  if (!fs.statSync(transcriptPath).isFile()) {
    throw new Error('Transcript must be a regular file');
  }
  const fd = fs.openSync(transcriptPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const previous = readCursor(fd, size, conversationId, destination);
    let { offset, generation } = previous;
    if (
      size < offset ||
      (previous.headHash &&
        previous.headHash !== hashPrefix(fd, Math.min(HEAD_BYTES, offset)))
    ) {
      offset = 0;
      generation += 1;
    }
    const length = size - offset;
    if (length <= 0) return null;
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(fd, buffer, 0, length, offset);
    const end = buffer.subarray(0, read).lastIndexOf(0x0a) + 1;
    if (end === 0) return null;
    const nextOffset = offset + end;
    const headHash = hashPrefix(fd, Math.min(HEAD_BYTES, nextOffset));
    return {
      raw: buffer.toString('utf8', 0, end),
      generation,
      offset,
      commit: () =>
        atomicWriteJson(cursorFile(conversationId, destination), {
          offset: nextOffset,
          generation,
          headHash,
        }),
    };
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { readRawDelta };
