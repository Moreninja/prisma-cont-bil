import { getDoc, serverTimestamp, setDoc } from "firebase/firestore";
import { controlRef, type Control } from "@/integrations/firebase/controls";
import { readControlsFromMirror } from "@/integrations/firebase/mirror-reads";
import { applyLocalMirrorMutation } from "@/integrations/firebase/sync-engine";
import { isBrowserOnline } from "@/lib/connectivity";
import {
  DEFAULT_JOURNAL_GRID_PREFS,
  JOURNAL_GRID_PREF_KIND,
  journalGridPrefControlId,
  parseJournalGridPrefsFromControl,
  readLocalJournalGridPrefs,
  sanitizeJournalGridPrefs,
  serializeJournalGridPrefsToControlData,
  writeLocalJournalGridPrefs,
  type JournalGridPreferences,
} from "@/lib/journal-grid-prefs";

/**
 * Loads user + entity journal grid column/sort preferences (6B):
 * 1. Checks scoped IndexedDB mirror first (0 Firestore reads when mirror is synced).
 * 2. Falls back to single `getDoc` on `entities/{entityId}/controls/ui_pref_jgrid_{uid}`.
 * 3. On missing doc or error, falls back cleanly to localStorage cache or system defaults.
 */
export async function loadJournalGridPreferences(
  entityId: string,
  uid: string,
): Promise<JournalGridPreferences> {
  if (!entityId || !uid) {
    return sanitizeJournalGridPrefs(DEFAULT_JOURNAL_GRID_PREFS);
  }
  const docId = journalGridPrefControlId(uid);

  try {
    const mirrorControls = await readControlsFromMirror(uid, entityId, [JOURNAL_GRID_PREF_KIND]);
    if (mirrorControls) {
      const found = mirrorControls.find((c) => c.id === docId);
      if (found) {
        const parsed = parseJournalGridPrefsFromControl(found);
        writeLocalJournalGridPrefs(uid, entityId, parsed);
        return parsed;
      }
      // Mirror is initialized and doc does not exist yet -> default without extra Firestore read
      return readLocalJournalGridPrefs(uid, entityId) ?? sanitizeJournalGridPrefs(null);
    }
  } catch {
    // Fall through to Firestore getDoc
  }

  if (!isBrowserOnline()) {
    return readLocalJournalGridPrefs(uid, entityId) ?? sanitizeJournalGridPrefs(null);
  }

  try {
    const snap = await getDoc(controlRef(entityId, docId));
    if (!snap.exists()) {
      return readLocalJournalGridPrefs(uid, entityId) ?? sanitizeJournalGridPrefs(null);
    }
    const rawData = snap.data() as Record<string, unknown>;
    const ctrl: Control = {
      id: snap.id,
      kind: String(rawData["kind"] ?? JOURNAL_GRID_PREF_KIND),
      name: String(rawData["name"] ?? ""),
      date: String(rawData["date"] ?? ""),
      amount: Number(rawData["amount"] ?? 0),
      data: (rawData["data"] as Record<string, string>) ?? {},
      updated:
        (rawData["updatedAt"] as { toDate?: () => Date } | undefined)
          ?.toDate?.()
          ?.toISOString?.() ?? "",
    };
    const parsed = parseJournalGridPrefsFromControl(ctrl);
    writeLocalJournalGridPrefs(uid, entityId, parsed);
    return parsed;
  } catch {
    // Safe fallback to local cache or defaults without breaking the page
    return readLocalJournalGridPrefs(uid, entityId) ?? sanitizeJournalGridPrefs(null);
  }
}

/**
 * Persists user + entity journal grid preferences to Firestore (`entities/{entityId}/controls/ui_pref_jgrid_{uid}`)
 * and updates both local IndexedDB mirror and localStorage cache.
 * Returns `{ syncedRemote: boolean }` so the caller knows whether remote persistence succeeded.
 */
export async function saveJournalGridPreferences(
  entityId: string,
  uid: string,
  prefs: JournalGridPreferences,
): Promise<{ syncedRemote: boolean; prefs: JournalGridPreferences }> {
  const clean = sanitizeJournalGridPrefs(prefs);
  writeLocalJournalGridPrefs(uid, entityId, clean);

  if (!entityId || !uid || !isBrowserOnline()) {
    return { syncedRemote: false, prefs: clean };
  }

  const docId = journalGridPrefControlId(uid);
  const data = serializeJournalGridPrefsToControlData(clean);
  const nowIso = new Date().toISOString();
  const today = nowIso.slice(0, 10);

  try {
    await setDoc(controlRef(entityId, docId), {
      entityId,
      ownerId: uid,
      kind: JOURNAL_GRID_PREF_KIND,
      name: "Preferências da grade de lançamentos",
      date: today,
      amount: 0,
      data,
      updatedAt: serverTimestamp(),
    });

    const controlRecord: Control = {
      id: docId,
      kind: JOURNAL_GRID_PREF_KIND,
      name: "Preferências da grade de lançamentos",
      date: today,
      amount: 0,
      data,
      updated: nowIso,
    };

    await applyLocalMirrorMutation({
      uid,
      entityId,
      upserts: [{ collection: "controls", records: [controlRecord] }],
    });

    return { syncedRemote: true, prefs: clean };
  } catch {
    return { syncedRemote: false, prefs: clean };
  }
}
