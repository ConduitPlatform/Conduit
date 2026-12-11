export interface TwitterUser {
  name: string;
  username: string;
  crated_at?: string;
  /** Present when the token has the users.email scope and the account has a confirmed email. */
  confirmed_email?: string;
}
