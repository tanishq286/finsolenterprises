import { Inject, Injectable } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import type { Role } from "@finsol/shared";

import { ENV, type Env } from "../../config/env.js";
import { OWNER_LOCK, type OwnerId, type OwnerLock } from "./owner-lock.js";

export interface SessionClaims {
  typ: "session";
  sub: string;
  role: Role;
  name: string;
  /** Set when the account is an allowlisted owner; required while the owner lock is on. */
  own?: OwnerId;
}

/** Signed sessions, issued after the Login Gateway's mobile OTP. */
@Injectable()
export class TokensService {
  constructor(
    private readonly jwt: JwtService,
    @Inject(ENV) private readonly env: Env,
    @Inject(OWNER_LOCK) private readonly lock: OwnerLock,
  ) {}

  signSession(user: { id: string; role: Role; name: string; own?: OwnerId | null }): {
    token: string;
    expiresAt: string;
  } {
    const expiresIn = this.env.SESSION_TTL_HOURS * 3600;
    const token = this.jwt.sign(
      {
        typ: "session",
        sub: user.id,
        role: user.role,
        name: user.name,
        ...(user.own ? { own: user.own } : {}),
      } satisfies SessionClaims,
      {
        secret: this.env.JWT_SECRET,
        expiresIn,
        issuer: "finsol",
        audience: "finsol-session",
      },
    );
    return { token, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() };
  }

  verifySession(token: string): SessionClaims | null {
    try {
      const c = this.jwt.verify<SessionClaims>(token, {
        secret: this.env.JWT_SECRET,
        issuer: ["finsol", "recoveryos"],
        audience: ["finsol-session", "recoveryos-session"],
      });
      if (c.typ !== "session") return null;
      // Under the owner lock a session counts only while its owner is still listed.
      return this.lock.allowsSession(c.own) ? c : null;
    } catch {
      return null;
    }
  }
}
