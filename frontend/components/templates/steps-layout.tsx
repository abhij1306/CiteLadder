import { useEffect, useRef, type ReactNode } from 'react';

import { RouteFill, StepsBody, StepsNav, StepsScroller } from '@/components/ui/record-chrome';
import { Pressable } from '@/components/ui/pressable';
import { FloatingBar } from '@/components/ui/selection-dock';
import { SidebarRowFace, SidebarRowLabel } from '@/components/ui/sidebar';
import { StepMark, stepState } from '@/components/ui/step-mark';

type StepItem<T extends string> = Readonly<{ value: T; label: string }>;

export function StepsLayout<T extends string>({
  label,
  steps,
  current,
  onStep,
  note,
  narrow = false,
  footerStart,
  footerEnd,
  children,
}: Readonly<{
  label: string;
  steps: readonly StepItem<T>[];
  current: T;
  onStep: (step: T) => void;
  note?: ReactNode;
  narrow?: boolean;
  footerStart: ReactNode;
  footerEnd: ReactNode;
  children: ReactNode;
}>) {
  const index = steps.findIndex((step) => step.value === current);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const active = document.activeElement;
    if (active === document.body || active?.id === 'main')
      scroller.current?.focus({ preventScroll: true });
  }, []);
  return (
    <RouteFill>
      <StepsScroller ref={scroller}>
        <StepsNav label={label} note={note}>
          {steps.map((step, position) => (
            <li key={step.value}>
              <StepRow
                step={step}
                position={position}
                current={index}
                onStep={() => onStep(step.value)}
              />
            </li>
          ))}
        </StepsNav>
        <StepsBody label={steps[index]?.label} narrow={narrow}>
          {children}
          <FloatingBar place="sticky" data-page-band="action-bar">
            {footerStart}
            {footerEnd}
          </FloatingBar>
        </StepsBody>
      </StepsScroller>
    </RouteFill>
  );
}

function StepRow<T extends string>({
  step,
  position,
  current,
  onStep,
}: Readonly<{ step: StepItem<T>; position: number; current: number; onStep: () => void }>) {
  const done = position < current;
  const face = (
    <>
      <StepMark state={stepState(position, current)} number={position + 1} />
      <SidebarRowLabel muted={position > current}>{step.label}</SidebarRowLabel>
    </>
  );
  if (done) {
    return (
      <SidebarRowFace asChild active={false}>
        <Pressable onClick={onStep}>
          {face}
          <span className="sr-only">(completed)</span>
        </Pressable>
      </SidebarRowFace>
    );
  }
  return (
    <SidebarRowFace
      active={position === current}
      still
      aria-current={position === current ? 'step' : undefined}
    >
      {face}
    </SidebarRowFace>
  );
}
