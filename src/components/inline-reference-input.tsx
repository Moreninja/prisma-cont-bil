import { useState } from "react";
import { Input } from "@/components/ui/input";
interface InlineReferenceInputProps {
  value: string;
  disabled: boolean;
  onCommit: (next: string) => void;
}

export function InlineReferenceInput({ value, disabled, onCommit }: InlineReferenceInputProps) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);

  const displayed = focused ? draft : value;

  return (
    <Input
      value={displayed}
      disabled={disabled}
      placeholder="Referência..."
      className="h-8 text-xs min-w-[130px]"
      onFocus={() => {
        setDraft(value);
        setFocused(true);
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        setFocused(false);
        const trimmed = draft.trim();
        if (trimmed !== value.trim()) {
          onCommit(trimmed);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          setDraft(value);
          setFocused(false);
          e.currentTarget.blur();
        }
      }}
    />
  );
}
