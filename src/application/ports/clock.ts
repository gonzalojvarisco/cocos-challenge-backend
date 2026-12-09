/** The current time, read by a use case where its decision needs it (order-submission plan, T9). */
export interface Clock {
  now(): Date;
}
