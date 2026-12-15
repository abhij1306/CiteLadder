import type { DefaultError, MutationFunctionContext, QueryClient } from '@tanstack/react-query';

type MutationEvent<TData, TVariables, TOnMutateResult> = Readonly<{
  client: QueryClient;
  data: TData;
  variables: TVariables;
  onMutateResult: TOnMutateResult;
}>;

export function afterMutation<TData, TVariables, TOnMutateResult = unknown>(
  run: (event: MutationEvent<TData, TVariables, TOnMutateResult>) => unknown,
) {
  const callbacks = {
    // oxlint-disable-next-line max-params
    onSuccess: (
      data: TData,
      variables: TVariables,
      onMutateResult: TOnMutateResult,
      { client }: MutationFunctionContext,
    ) => run({ client, data, variables, onMutateResult }),
  };
  return callbacks.onSuccess;
}

export function afterMutationError<TVariables, TOnMutateResult = unknown>(
  run: (
    event: Readonly<{
      client: QueryClient;
      error: DefaultError;
      variables: TVariables;
      onMutateResult: TOnMutateResult | undefined;
    }>,
  ) => unknown,
) {
  return afterMutation<DefaultError, TVariables, NoInfer<TOnMutateResult> | undefined>(
    ({ data, ...event }) => run({ ...event, error: data }),
  );
}

export function afterSettled<TData, TVariables, TOnMutateResult = unknown>(
  run: (
    event: Readonly<{
      client: QueryClient;
      data: TData | undefined;
      error: DefaultError | null;
      variables: TVariables;
      onMutateResult: TOnMutateResult | undefined;
    }>,
  ) => unknown,
) {
  const callbacks = {
    // oxlint-disable-next-line max-params
    onSettled: (
      data: TData | undefined,
      error: DefaultError | null,
      variables: TVariables,
      onMutateResult: NoInfer<TOnMutateResult> | undefined,
      { client }: MutationFunctionContext,
    ) => run({ client, data, error, variables, onMutateResult }),
  };
  return callbacks.onSettled;
}
