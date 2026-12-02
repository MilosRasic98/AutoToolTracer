/**
 * Turning planner warnings into plain language for the UI (pure).
 *
 * The bin planner labels cutouts as "Pocket 3 (tool <uuid>)" / "Finger cutout 4 (tool <uuid>)" /
 * "Label recess 2 (feature <uuid>)" / "12 holes of feature <uuid>" and may name an item as
 * "Tool <uuid>" / "Feature <uuid>" elsewhere (the seam notes do). Users know their things by
 * name, a depth problem the layout check already reports per item should not be listed a second
 * time for every cutout, and settings are called what the UI calls them.
 */
import type { Feature, ToolItem } from '@/core/types';
import type { LayoutIssue } from '@/layout';

const TOOL_REF = /^(Pocket|Finger cutout) \d+ \(tool ([^)]+)\)/;
const FEATURE_REF = /^(Label recess|Tray|Hole|Slot) \d+ \(feature ([^)]+)\)/;
const FEATURE_GROUP = /^(\d+) (label recesses|trays|holes|slots) of feature (\S+)/;
/** "tool <id>" / "Tool <id>" / "feature <id>" anywhere in a message (ids are UUIDs or other long tokens without spaces). */
const ITEM_ID = /\b(?:[Tt]ool|[Ff]eature) ([A-Za-z0-9][A-Za-z0-9_-]{5,})/g;

/** Internal setting values the planner may quote, as the UI labels them. */
const SETTING_LABELS: [RegExp, string][] = [
  [/seams ['"]avoid-cutouts['"]/g, 'the "Avoid pockets" seam setting'],
  [/['"]avoid-cutouts['"]/g, '"Avoid pockets"'],
  [/coverage ['"]used-cells['"]/g, 'the "Only where tools are" fill setting'],
  [/['"]used-cells['"]/g, '"Only where tools are"'],
];

const FEATURE_WORD: Record<string, string> = { 'Label recess': 'The label spot', Tray: 'The tray', Hole: 'A hole of', Slot: 'A slot of' };

/** Replace item ids by names and internal setting values by their labels. */
function plainWords(text: string, names: ReadonlyMap<string, string>): string {
  let out = text.replace(ITEM_ID, (all, id: string) => {
    const name = names.get(id);
    return name ? `"${name}"` : all;
  });
  for (const [re, label] of SETTING_LABELS) out = out.replace(re, label);
  // piece names as the planner writes them ("holder-2of4") read better with spaces
  out = out.replace(/\b(holder|bin)-(\d+)of(\d+)\b/g, '$1 piece $2 of $3');
  return out;
}

export function humanizeWarnings(
  warnings: readonly string[],
  tools: readonly Pick<ToolItem, 'id' | 'name'>[],
  issues: readonly LayoutIssue[] = [],
  features: readonly Pick<Feature, 'id' | 'name'>[] = [],
): string[] {
  const names = new Map<string, string>();
  for (const t of tools) names.set(t.id, t.name);
  for (const f of features) names.set(f.id, f.name);
  const tooDeep = new Set<string>();
  for (const issue of issues) if (issue.kind === 'too-deep') for (const id of issue.toolIds) tooDeep.add(id);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of warnings) {
    let text = w;
    const tool = TOOL_REF.exec(w);
    const feature = tool ? null : FEATURE_REF.exec(w);
    const group = tool || feature ? null : FEATURE_GROUP.exec(w);
    const id = tool?.[2] ?? feature?.[2] ?? group?.[3];
    // Already reported as a "too deep" error for this item.
    if (id && tooDeep.has(id) && /depths? clamped|no room/i.test(w)) continue;
    if (tool) {
      const what = tool[1] === 'Pocket' ? 'The pocket' : 'A finger cutout';
      const name = names.get(tool[2]!);
      text = `${what} of ${name ? `"${name}"` : 'a tool'}${w.slice(tool[0].length)}`;
    } else if (feature) {
      const name = names.get(feature[2]!);
      const word = FEATURE_WORD[feature[1]!] ?? 'The feature';
      // "The label spot "X"" / "A hole of "X""
      text = `${word} ${name ? `"${name}"` : word.endsWith('of') ? 'a feature' : ''}`.trimEnd() + w.slice(feature[0].length);
    } else if (group) {
      const name = names.get(group[3]!);
      text = `${group[1]} ${group[2]} of ${name ? `"${name}"` : 'a feature'}${w.slice(group[0].length)}`;
    }
    // Any other message that names an item by id, or quotes a setting by its internal value.
    text = plainWords(text, names);
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/** One seam note in the user's words (see `Derived.seamNotes`). */
export function humanizeSeamNote(message: string, tools: readonly Pick<ToolItem, 'id' | 'name'>[], features: readonly Pick<Feature, 'id' | 'name'>[] = []): string {
  const names = new Map<string, string>();
  for (const t of tools) names.set(t.id, t.name);
  for (const f of features) names.set(f.id, f.name);
  return plainWords(message, names).replace(/ \((x|y) = [-\d.]+ mm\)/, '');
}
