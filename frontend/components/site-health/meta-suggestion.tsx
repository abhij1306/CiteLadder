import type { MetaSuggestion, MetaSuggestionField } from '@citeladder/contracts/site-health';

import { Button, IconButton } from '@/components/ui/button';
import { ClampText } from '@/components/ui/clamp-text';
import { CopyButton } from '@/components/ui/copy-button';
import { Icon } from '@/components/ui/icon';
import { Inline } from '@/components/ui/layout';
import { Text } from '@/components/ui/typography';
import { formatCount } from '@/lib/format';
import { RefreshCw, Sparkles } from '@/lib/icons';

export const SUGGESTION_LABEL: Record<MetaSuggestionField, string> = {
  title: 'Suggested title',
  meta_description: 'Suggested meta description',
};

export const CURRENT_LABEL: Record<MetaSuggestionField, string> = {
  title: 'Title',
  meta_description: 'Meta description',
};

const FAILURE_LABEL: Record<string, string> = {
  ai_credits_exhausted: 'AI credits used up',
  model_not_configured: 'Model unavailable',
  ai_pricing_unavailable: 'Model unavailable',
  out_of_range: 'No suggestion in range',
  invalid_output: 'No usable suggestion',
  page_unavailable: 'Page not audited',
};

function failureLabel(code: string) {
  return FAILURE_LABEL[code] ?? "Couldn't generate";
}

export function MetaSuggestionView({
  suggestion,
  generating,
  allowed,
  subject,
  onGenerate,
}: Readonly<{
  suggestion: MetaSuggestion | null | undefined;
  generating: boolean;
  allowed: boolean;
  subject: string;
  onGenerate: () => void;
}>) {
  if (generating || suggestion?.status === 'pending')
    return (
      <Text variant="description" aria-live="polite">
        Generating…
      </Text>
    );
  if (suggestion === undefined) return null;
  if (suggestion === null)
    return (
      <Button
        variant="quiet"
        onClick={onGenerate}
        disabled={!allowed}
        aria-label={`Generate for ${subject}`}
      >
        <Icon icon={Sparkles} />
        Generate
      </Button>
    );
  if (suggestion.status === 'failed')
    return (
      <Inline gap="item">
        <Text variant="body" tone="negative">
          {failureLabel(suggestion.error_code)}
        </Text>
        <IconButton
          icon={RefreshCw}
          label={`Try again for ${subject}`}
          onClick={onGenerate}
          disabled={!allowed}
        />
      </Inline>
    );
  return (
    <Inline gap="item">
      <ClampText text="body" box="fill">
        {suggestion.text}
      </ClampText>
      <Text variant="caption" numeric wrap="nowrap">
        {formatCount([...suggestion.text].length)} chars
      </Text>
      <Inline gap="none">
        <CopyButton
          value={suggestion.text}
          iconOnly
          variant="quiet"
          aria-label={`Copy suggestion for ${subject}`}
        />
        <IconButton
          icon={RefreshCw}
          label={`Regenerate for ${subject}`}
          onClick={onGenerate}
          disabled={!allowed}
        />
      </Inline>
    </Inline>
  );
}
