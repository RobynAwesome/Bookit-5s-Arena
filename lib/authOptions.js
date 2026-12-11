import GoogleProviderImport from 'next-auth/providers/google';
import FacebookProviderImport from 'next-auth/providers/facebook';
import CredentialsProviderImport from 'next-auth/providers/credentials';
import connectDB from '@/lib/mongodb';
import User from '@/models/User';
import { getAuthEnv, getFirstEnv } from '@/lib/config/env';
import { canAssumeRole, defaultActiveRole, normalizeRoles } from '@/lib/roles';
import { notifyNewAccount } from '@/lib/messaging/accountWelcome';
import {
  projectSessionFromToken,
  reconcileJwtTokenWithUserStore,
} from '@/lib/authSessionReconcile';

const GoogleProvider = GoogleProviderImport.default || GoogleProviderImport;
const FacebookProvider = FacebookProviderImport.default || FacebookProviderImport;
const CredentialsProvider = CredentialsProviderImport.default || CredentialsProviderImport;
const authEnv = getAuthEnv();
const googleClientId = getFirstEnv('GOOGLE_CLIENT_ID');
const googleClientSecret = getFirstEnv('GOOGLE_CLIENT_SECRET');
const facebookClientId = getFirstEnv('FACEBOOK_CLIENT_ID');
const facebookClientSecret = getFirstEnv('FACEBOOK_CLIENT_SECRET');

// Auto-generate a @handle from a display name: "John Doe" → "john_doe"
const makeUsername = (name = '') =>
  name
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 30) || 'player';

export const authOptions = {
  providers: [
    // ── Google OAuth2 ──────────────────────────────────────────
    ...(googleClientId && googleClientSecret
      ? [
          GoogleProvider({
            clientId: googleClientId,
            clientSecret: googleClientSecret,
          }),
        ]
      : []),

    // ── Facebook OAuth — only active when credentials are configured ──
    // To enable: add FACEBOOK_CLIENT_ID and FACEBOOK_CLIENT_SECRET to .env.local
    // Then set NEXT_PUBLIC_FACEBOOK_ENABLED=true in .env.local
    ...(facebookClientId && facebookClientSecret
      ? [
          FacebookProvider({
            clientId: facebookClientId,
            clientSecret: facebookClientSecret,
          }),
        ]
      : []),

    // ── Email + Password ───────────────────────────────────────
    CredentialsProvider({
      name: 'credentials',
      credentials: {
        email: { label: 'Email', type: 'email' },
        password: { label: 'Password', type: 'password' },
      },
      async authorize(credentials) {
        if (!credentials?.email || !credentials?.password) {
          throw new Error('Email and password are required');
        }

        // Ensure email and password are strings to prevent NoSQL injection
        if (typeof credentials.email !== 'string' || typeof credentials.password !== 'string') {
          throw new Error('Invalid credentials format');
        }

        await connectDB();
        const user = await User.findOne({ email: credentials.email.toLowerCase().trim() });

        if (!user || !user.password) {
          throw new Error('No account found with this email');
        }

        const isValid = await user.comparePassword(credentials.password);
        if (!isValid) {
          throw new Error('Incorrect password');
        }

        return {
          id: user._id.toString(),
          name: user.name,
          email: user.email,
          role: defaultActiveRole(user.email, user.roles || [user.role || 'user']),
          roles: normalizeRoles(user.email, user.roles || [user.role || 'user']),
          activeRole: defaultActiveRole(user.email, user.roles || [user.role || 'user']),
          username: user.username,
          image: user.profileImage || user.image,
        };
      },
    }),
  ],

  session: {
    strategy: 'jwt',
  },

  callbacks: {
    // Add id, role and username to the JWT token
    async jwt({ token, user, account, trigger, session: updateSession }) {
      const currentRoles = normalizeRoles(
        token.email,
        token.roles || [token.role || 'user'],
      );

      // Handle session.update() calls from the client
      if (trigger === 'update' && updateSession) {
        token.roles = currentRoles;
        if (updateSession.name !== undefined) token.name = updateSession.name;
        if (updateSession.username !== undefined) token.username = updateSession.username;
        if (updateSession.image !== undefined) token.picture = updateSession.image;
        // Role switching: allow the requested role only if the account can actually assume it.
        if (updateSession.activeRole !== undefined) {
          if (canAssumeRole(token.email, currentRoles, updateSession.activeRole)) {
            token.activeRole = updateSession.activeRole;
            token.role = updateSession.activeRole;
          }
        }
        if (!canAssumeRole(token.email, currentRoles, token.activeRole)) {
          const fallbackRole = defaultActiveRole(token.email, currentRoles);
          token.activeRole = fallbackRole;
          token.role = fallbackRole;
        }
        return token;
      }

      if (user) {
        const roles = normalizeRoles(user.email, user.roles || [user.role || 'user']);
        const fallbackRole = defaultActiveRole(user.email, roles);
        token.id = user.id;
        token.roles = roles;
        token.activeRole = fallbackRole;
        token.role = fallbackRole;
        token.username = user.username;
        if (user.image) token.picture = user.image;
      }

      // Handle social sign-in: upsert user in DB using normalized lowercase email
      if (account?.provider === 'google' || account?.provider === 'facebook') {
        await connectDB();
        const normalizedEmail = String(token.email || '').toLowerCase().trim();
        let dbUser = await User.findOne({ email: normalizedEmail });

        if (!dbUser) {
          // New social user — auto-generate username from their name
          dbUser = await User.create({
            name: token.name,
            email: normalizedEmail,
            image: token.picture,
            username: makeUsername(token.name),
            roles: ['user'],
          });
          await notifyNewAccount(dbUser);
        } else if (!dbUser.username) {
          // Back-fill username for existing users who don't have one yet
          dbUser.username = makeUsername(dbUser.name);
          await dbUser.save();
        }

        token.id = dbUser._id.toString();
        token.email = dbUser.email;
        token.roles = normalizeRoles(dbUser.email, dbUser.roles || [dbUser.role || 'user']);
        token.activeRole = defaultActiveRole(dbUser.email, token.roles);
        token.role = token.activeRole;
        token.username = dbUser.username;
        token.sessionInvalidated = false;
        token.invalidationReason = null;
        // Prefer user's uploaded avatar over the OAuth picture
        if (dbUser.profileImage) token.picture = dbUser.profileImage;
      }

      // On subsequent requests (not initial sign-in, not explicit update), reconcile
      // token.id and roles against live DB:
      // - Preserved user IDs refresh roles/username/profileImage from live DB.
      // - Superseded pre-cutover IDs (missing from active DB) fail closed to force re-sign-in.
      if (!user && !account && trigger !== 'update' && token.id) {
        try {
          await connectDB();
          return await reconcileJwtTokenWithUserStore(token, {
            findUserById: (id) =>
              User.findById(id).select('_id email roles role username profileImage').lean(),
          });
        } catch {
          console.warn('[JWT_DB_LOOKUP_FAILED] Proceeding with cached token.');
        }
      }

      if (token.sessionInvalidated) {
        return token;
      }

      token.roles = normalizeRoles(token.email, token.roles || [token.role || 'user']);
      if (!canAssumeRole(token.email, token.roles, token.activeRole)) {
        token.activeRole = defaultActiveRole(token.email, token.roles);
        token.role = token.activeRole;
      }

      return token;
    },

    // Expose id, roles, activeRole, username and image on the session object
    async session({ session, token }) {
      return projectSessionFromToken(session, token);
    },
  },

  pages: {
    signIn: '/login',
    error: '/login',
  },

  secret: authEnv.secret,
};
