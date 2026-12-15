import { FigureStrip } from '@/components/ui/figure-strip';
import { InfoHint } from '@/components/ui/info-hint';
import { StatusMark } from '@/components/ui/status-mark';
import { formatCount } from '@/lib/format';
import {
  ACTION_GOAL_HINT,
  ACTION_GOAL_LABEL,
  goalCountPhrase,
  goalCountWords,
} from '@/lib/agent/vocabulary';
import type { ActionTree } from '@/lib/api/actions';
import { actionGoalSchema, type ActionGoal } from '@citeladder/contracts/actions';

export function GoalStrip({
  goals,
  failed,
  onJump,
}: Readonly<{
  goals: ActionTree['goals'] | undefined;
  failed: boolean;
  onJump: (goal: ActionGoal) => void;
}>) {
  return (
    <FigureStrip
      label="Goals"
      labelRole="body"
      subLine
      segments={actionGoalSchema.options.map((goal) => {
        const entry = failed ? undefined : goals?.find((candidate) => candidate.goal === goal);
        const label = ACTION_GOAL_LABEL[goal];
        const phrase = entry ? goalCountPhrase(goal, entry.count) : null;
        return {
          key: goal,
          label,
          loading: !failed && !goals,
          value: entry ? <span title={phrase ?? undefined}>{formatCount(entry.count)}</span> : null,
          sub: entry ? goalCountWords(goal, entry.count) : undefined,
          missingState: 'unavailable',
          marker: (
            <>
              {entry?.blocking ? (
                <StatusMark variant="severity" value="critical">
                  Blocking
                </StatusMark>
              ) : null}
              <InfoHint label={`About ${label}`}>{ACTION_GOAL_HINT[goal]}</InfoHint>
            </>
          ),
          actionLabel: [`Go to ${label}`, phrase, entry?.blocking ? 'blocking' : null]
            .filter(Boolean)
            .join(', '),
          onSelect: () => onJump(goal),
        };
      })}
    />
  );
}
