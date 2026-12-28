/**
 * Shared visual tokens for synthetic (grouping) accounting rows across the entire app:
 * Plano de Contas, Balancete, Balanço Patrimonial, Balancete compartilhado, prévia de importação,
 * e modais de seleção de Categoria e Conta Contábil.
 */

/** Full-row gray fill (#A6A6A6) for synthetic accounts inside data tables (Grid, Balancete, Balanço, import preview). */
export const SYNTHETIC_TABLE_ROW_CLASS =
  "bg-[#A6A6A6] hover:bg-[#9B9B9B] font-medium text-neutral-950 dark:[&_td]:text-neutral-950";

/** Full-row gray fill (#A6A6A6) for synthetic accounts inside tree/list views (Plano de Contas). */
export const SYNTHETIC_TREE_ROW_CLASS =
  "bg-[#A6A6A6] hover:bg-[#9B9B9B] font-medium text-neutral-950";

/** Full-row gray fill (#A6A6A6) for non-selectable superior synthetic group headers inside picker modals. */
export const SYNTHETIC_PICKER_HEADER_CLASS =
  "bg-[#A6A6A6] text-neutral-950 border-y border-black/15 first:border-t-0 select-none";

/** Full-row gray fill (#A6A6A6) for selectable synthetic account rows inside picker modals (e.g. Razão / Conta pai). */
export const SYNTHETIC_PICKER_OPTION_CLASS = "bg-[#A6A6A6] hover:bg-[#9B9B9B] text-neutral-950";
