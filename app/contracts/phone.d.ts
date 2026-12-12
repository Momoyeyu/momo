/** A process change invalidates the entire cursor. Events carry no private message data. */
export interface PhoneVersion {
  streamId: string;
  revision: number;
}

export interface PhoneChange extends PhoneVersion {
  kind:
    | "message"
    | "conversation"
    | "typing"
    | "delivery"
    | "account"
    | "activity"
    | "attention"
    | "reset";
}
