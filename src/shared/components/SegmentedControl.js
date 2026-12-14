"use client";

import { cn } from "@/shared/utils/cn";

/**
 * Segment control (tab/period switcher).
 *
 * `suppressHydrationWarning` on each BUTTON is load-bearing: this lane is a
 * pure-client i18n (src/i18n/runtime.js rewrites text nodes with a
 * MutationObserver), while the server always renders the SOURCE label
 * ("Overview"). A client whose locale cookie is set therefore has the label
 * rewritten to its translation ("概览") before React 19 hydrates, and React
 * then reports a client/server text mismatch on exactly that text node.
 *
 * The attribute goes on the BUTTON, not the wrapper div: React's hydration
 * check for a host element's text skips that element's DIRECT text children
 * (react-dom hydrate: `!0 === props.suppressHydrationWarning ||
 * checkForUnmatchedText(...)`), and the label text is a direct child of the
 * button, not of the wrapper. Opting the button out lets the rewrite happen
 * without the warning; React re-renders the same labels on its next commit,
 * which the observer then re-translates idempotently (node._originalText).
 */
export default function SegmentedControl({
  options = [],
  value,
  onChange,
  size = "md",
  ariaLabel = "View",
  className,
}) {
  const sizes = {
    sm: "h-7 text-xs",
    md: "h-9 text-sm",
    lg: "h-11 text-base",
  };

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn(
        "inline-flex items-center p-1 rounded-full overflow-x-auto lg-inset",
        className
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          suppressHydrationWarning
          type="button"
          onClick={() => onChange(option.value)}
          aria-pressed={value === option.value}
          className={cn(
            "lg-btn shrink-0 px-4 rounded-full font-medium transition-all duration-300 [transition-timing-function:var(--lg-ease-spring)]",
            sizes[size],
            value === option.value
              ? "lg-segment-active bg-white/90 text-text-main dark:bg-white/12"
              : "text-text-muted hover:text-text-main"
          )}
        >
          {option.icon && (
            <span className="material-symbols-outlined text-[16px] mr-1.5">
              {option.icon}
            </span>
          )}
          {option.label}
        </button>
      ))}
    </div>
  );
}
