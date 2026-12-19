import { TypedEventEmitter } from "futurise";

import { ENTER } from "../constants/ENTER.js";
import type { CleanupCallback, Definition, Event, State } from "../types";
import type { RuntimeEventInternal } from "../types/RuntimeEvent.js";

/**
 * A state machine is a computational model that represents a system with a finite number of states and transitions between those states.
 * The `StateMachine` class provides a way to define and manage state machines in TypeScript, allowing for the handling of events, state transitions, and context management.
 *
 * @template S - The type of the states in the state machine.
 * @template E - The type of the events that can trigger state transitions.
 * @template Context - The type of the context object that can be used to store additional data relevant to the state machine's operation.
 */
export class StateMachine<
  S extends State,
  E extends Event,
  const Context = unknown,
> extends TypedEventEmitter<RuntimeEventInternal<S, E, Context>> {
  /**
   * The context of the state machine, which can be used to store additional data that is relevant to the state machine's operation. The context is passed to the event handlers of the state machine, and can be used to maintain state across transitions.
   */
  context: Context | undefined;

  /**
   * The definition of the state machine, which includes the states, events, and transitions that define the behavior of the state machine. This definition is used to determine how the state machine responds to events and transitions between states.
   */
  #definition: Definition<S, E, Context>;

  /**
   * The current state of the state machine, which represents the state that the state machine is currently in.
   */
  #state: S;

  /**
   * A cleanup function that is called when the state machine transitions to a new state. This function is returned by the `ENTER` handler of the current state, and is called with the event that triggered the transition, the new state, and the context of the state machine.
   */
  #cleanup?: CleanupCallback<S, E, Context>;

  /**
   * Whether `dispose()` has been called. Once `true`, `send()` is a silent no-op and further
   * `dispose()` calls short-circuit.
   */
  #disposed: boolean;

  /**
   * Whether the state machine is handling an event. Meanwhile, `send()` queues the events it
   * receives in `#pendingEventList`.
   */
  #handling: boolean;

  /**
   * Events sent while the state machine handles another event, handled in the order they were
   * sent once it is done.
   */
  #pendingEventList: E[];

  /**
   * Creates a new instance of the `StateMachine` class.
   *
   * @param definition - The definition of the state machine, which includes the states, events, and transitions that define the behavior of the state machine.
   * @param initialState - The initial state of the state machine, which is the state that the state machine will be in when it is first created.
   * @param context - An optional context object that can be used to configure the state machine's behavior.
   */
  constructor(
    definition: Definition<S, E, Context>,
    initialState: NoInfer<S>,
    context?: Context,
  ) {
    super();
    this.#definition = definition;
    this.#state = initialState;
    this.#disposed = false;
    this.#handling = false;
    this.#pendingEventList = [];
    this.context = context;
    this.send = (event: E) => this.#send(event);
    this.dispose = () => this.#dispose();
  }

  /**
   * Sends an event to the state machine, triggering any matching transition defined for the
   * current state. Bound to the instance so it can be passed as a callback.
   *
   * An event sent while the state machine handles another one, such as from a transition handler,
   * an `ENTER` hook, a cleanup callback, or a runtime event listener, is queued and handled once
   * that one is done, in the order it was sent. The outer `send()` call returns once every queued
   * event is handled. If handling an event throws, the queued events are dropped and the outer
   * `send()` call throws the error.
   *
   * @param event - The event to dispatch.
   */
  send: (event: E) => void;

  #send(event: E) {
    if (this.#disposed) {
      return;
    }
    const pendingEventList = this.#pendingEventList;
    if (this.#handling) {
      pendingEventList.push(event);
      return;
    }
    this.#handling = true;
    try {
      this.#handle(event);
      // Iterating over an array also visits the items added to it meanwhile
      for (const pendingEvent of pendingEventList) {
        if (this.#disposed) {
          break;
        }
        this.#handle(pendingEvent);
      }
    } finally {
      this.#handling = false;
      pendingEventList.length = 0;
    }
  }

  /**
   * Handles an event in the current state: calls the matching transition handler, updates the
   * state, then runs the cleanup, `ENTER` hook, and listeners that apply. Dispatches
   * `ignoredevent` instead when no handler matches.
   */
  #handle(event: E) {
    const definition = this.#definition;
    const transitions =
      definition[this.#state.type as keyof typeof definition & string];
    const state = this.#state;
    const handler =
      transitions?.[event.type as keyof typeof transitions & string];

    if (handler == null) {
      if (!this.hasListeners("ignoredevent")) {
        return;
      }
      this.dispatchEvent({
        state,
        target: this,
        timeStamp: Date.now(),
        trigger: event,
        type: "ignoredevent",
      });
      return;
    }

    const { context } = this;
    const nextState =
      (handler as StateEventHandler<S, E, Context>)(event, state, context) ??
      state;

    if (nextState.type !== state.type) {
      // Set first, so that the cleanup, `ENTER` hook, and listeners see the new state
      this.#state = nextState;
      const cleanup = this.#cleanup;
      const enter =
        definition[nextState.type as keyof typeof definition & string]?.[ENTER];
      if (
        cleanup != null ||
        enter != null ||
        this.hasListeners("statetransition")
      ) {
        const transitionEvent = {
          previousState: state,
          state: nextState,
          target: this,
          timeStamp: Date.now(),
          trigger: event,
          type: "statetransition",
        } as const;

        cleanup?.(transitionEvent, nextState, context);
        this.#cleanup =
          (enter as StateEnterHandler<S, E, Context>)?.(
            transitionEvent,
            nextState,
            context,
          ) ?? undefined;

        this.dispatchEvent(transitionEvent);
      } else {
        this.#cleanup = undefined;
      }
      return;
    }

    if (nextState !== state) {
      this.#state = nextState;
    }

    if (!this.hasListeners("selftransition")) {
      return;
    }
    this.dispatchEvent({
      previousState: state,
      state: nextState,
      target: this,
      timeStamp: Date.now(),
      trigger: event,
      type: "selftransition",
    });
  }

  /**
   * The current state of the state machine.
   */
  get state() {
    return this.#state;
  }

  /**
   * The definition of the state machine, which includes the states, events, and transitions that define the behavior of the state machine.
   */
  get definition() {
    return this.#definition;
  }

  /**
   * Whether the state machine has been disposed. Once `true`, `send()` becomes a silent no-op and
   * subsequent calls to `dispose()` are ignored. No further runtime events are emitted after the
   * final `dispose` event.
   */
  get disposed() {
    return this.#disposed;
  }

  /**
   * Creates a new instance of the `StateMachine` class with the same definition, state, and context as the current instance.
   * @returns A new `StateMachine` instance that is a clone of the current instance.
   */
  clone(): StateMachine<S, E, Context> {
    return new StateMachine(this.#definition, this.#state, this.context);
  }

  /**
   * Disposes the state machine: emits a final `dispose` runtime event, invokes the pending cleanup callback (if any) returned by the most recent `ENTER` hook, and marks the machine as disposed. Bound to the instance so it can be passed as a callback.
   *
   * After this call, `send()` becomes a silent no-op and no further runtime events are emitted.
   * Idempotent: calling `dispose()` on an already-disposed machine returns immediately without
   * re-dispatching the event or re-running the cleanup.
   */
  dispose: () => void;

  #dispose() {
    if (this.#disposed) {
      return;
    }

    if (!this.hasListeners("dispose") && this.#cleanup == null) {
      this.#disposed = true;
      return;
    }

    const disposeEvent = {
      previousState: this.#state,
      target: this,
      timeStamp: Date.now(),
      type: "dispose",
    } as const;

    this.dispatchEvent(disposeEvent);

    this.#cleanup?.(disposeEvent, this.#state, this.context);
    this.#cleanup = undefined;

    this.#disposed = true;
  }
}

type StateEventHandler<S extends State, E extends Event, Context> = (
  event: E,
  state: S,
  context?: Context,
) => S;

type StateEnterHandler<S extends State, E extends Event, Context> = (
  event: RuntimeEventInternal<S, E, Context>,
  state: S,
  context?: Context,
) => CleanupCallback<S, E, Context> | undefined;
