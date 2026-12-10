export interface PushSettings {
  readonly publicKey: string;
  readonly subscription: { readonly preview: boolean; readonly endpoint: string } | null;
}

export interface PushRegistration {
  readonly preview: boolean;
  readonly subscription: {
    readonly endpoint: string;
    readonly keys: { readonly p256dh: string; readonly auth: string };
    readonly expirationTime?: number | null | undefined;
  };
}

export interface TaskPush {
  readonly installation: string;
  readonly actorId: string;
  readonly ref: string;
  readonly badge: number;
  readonly title: string;
  readonly body?: string;
}
