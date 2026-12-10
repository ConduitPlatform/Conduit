import { SlackUser } from './slack.user.js';

export interface SlackResponse {
  data: {
    ok: boolean;
    profile: SlackUser;
  };
}

export interface SlackAuthTestResponse {
  data: {
    ok: boolean;
    user_id?: string;
    team_id?: string;
  };
}
