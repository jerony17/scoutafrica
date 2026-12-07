import type { InputHTMLAttributes, ReactNode } from "react";

// Shared, high-contrast form styling for registration, sign-in and the
// player profile form. Readable on phones in light or dark mode:
//   - entered text: gray-900 (#111827), ~17.7:1 on white;
//   - placeholder: gray-600 (#4B5563), ~7.6:1;
//   - border: gray-500 (#6B7280), ~4.8:1, so the field edge stays visible;
//   - 16px text (text-base) so iPhones don't zoom in when a field is tapped.
// The colours are set explicitly, never inherited from the page.
export const fieldInputClass =
  "block w-full rounded-lg border border-gray-500 bg-white px-4 py-3 text-base text-gray-900 placeholder:text-gray-600 " +
  "caret-green-700 shadow-sm focus:border-green-600 focus:outline-none focus:ring-2 focus:ring-green-600/40 " +
  "disabled:bg-gray-100 disabled:text-gray-700";

export const fieldLabelClass = "mb-1.5 block text-sm font-semibold text-gray-900";

// A permanent label above its input (linked by id, so tapping the label
// focuses the field and screen readers announce it).
export default function FormField({
  id,
  label,
  hint,
  trailing,
  className = "mb-4",
  ...inputProps
}: {
  id: string;
  label: string;
  hint?: string;
  trailing?: ReactNode;
  className?: string;
} & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className={className}>
      <label htmlFor={id} className={fieldLabelClass}>
        {label}
      </label>
      <div className="relative">
        <input
          id={id}
          aria-describedby={hint ? `${id}-hint` : undefined}
          className={`${fieldInputClass}${trailing ? " pr-20" : ""}`}
          {...inputProps}
        />
        {trailing && <div className="absolute inset-y-0 right-2 flex items-center">{trailing}</div>}
      </div>
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-sm text-gray-700">
          {hint}
        </p>
      )}
    </div>
  );
}
