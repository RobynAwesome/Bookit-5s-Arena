export const dynamic = 'force-dynamic';
import { NextResponse } from 'next/server';
import { getAuthSession } from '@/lib/getSession';
import { isSuperAdmin, requireRole } from '@/lib/roles';
import { isFeatureEnabled } from '@/lib/features';
import connectDB from '@/lib/mongodb';
import Court from '@/models/Court';
import { parseCourtCreatePayload } from '@/lib/courtInput';
import { normalizeCourtImageFilename } from '@/lib/courtImage';

function publicCourtResponse(courts, status = 200, state = 'verified-source') {
  const response = NextResponse.json(courts, { status });
  response.headers.set('X-FivesArena-Data-State', state);
  if (status === 200) {
    response.headers.set('Cache-Control', 'public, s-maxage=60, stale-while-revalidate=120');
  } else {
    response.headers.set('Cache-Control', 'no-store');
  }
  return response;
}

function courtAccessContext(session) {
  return {
    userId: session.user.id,
    activeRole: session.user.activeRole,
    email: session.user.email,
  };
}

function stripOperatorFields(court) {
  const rest = { ...court };
  delete rest.contactEmail;
  delete rest.staffAssignments;
  return {
    ...rest,
    image: normalizeCourtImageFilename(court.image),
  };
}

// GET /api/courts — fetch all active public courts or operator courts (?mine=true)
export async function GET(request) {
  const { searchParams } = new URL(request.url);
  const mine = searchParams.get('mine') === 'true';

  try {
    let filter = { active: { $ne: false } };

    if (mine) {
      const session = await getAuthSession();
      if (!session?.user?.id) {
        return NextResponse.json({ error: 'You must be logged in' }, { status: 401 });
      }
      const superAdmin = isSuperAdmin(session.user.email);
      const isAdmin = requireRole(session, 'admin');
      const isSecurityStaff = session.user.activeRole === 'security_guard';
      if (!superAdmin && !isAdmin && !isSecurityStaff) {
        return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
      }
      const canManage = await isFeatureEnabled('admin.courts.manage', courtAccessContext(session), { strict: true });
      if (!canManage) {
        return NextResponse.json({ error: 'You do not have permission to manage courts' }, { status: 403 });
      }
      await connectDB();
      if (superAdmin) {
        filter = {};
      } else if (isAdmin) {
        filter = {
          $or: [
            { owner: session.user.id },
            { staffAssignments: { $elemMatch: { user: session.user.id, scopes: 'courts.manage' } } },
          ],
        };
      } else {
        filter = { staffAssignments: { $elemMatch: { user: session.user.id, scopes: 'courts.manage' } } };
      }

      const managedCourts = await Court.find(filter)
        .sort({ sortOrder: 1, createdAt: 1 })
        .lean();

      if (isSecurityStaff && !superAdmin && managedCourts.length === 0) {
        return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
      }

      return NextResponse.json(managedCourts, {
        status: 200,
        headers: { 'Cache-Control': 'private, no-store' },
      });
    }

    await connectDB();

    const courts = await Court.find(filter)
      .sort({ sortOrder: 1, createdAt: 1 })
      .lean();

    const publicCourts = courts.map(stripOperatorFields);
    return publicCourtResponse(publicCourts, 200, publicCourts.length > 0 ? 'verified-source' : 'database-empty');
  } catch (error) {
    console.error('GET /api/courts error:', error);
    if (!mine) {
      return publicCourtResponse([], 503, 'unavailable');
    }
    return NextResponse.json({ error: 'Failed to fetch courts' }, { status: 500 });
  }
}

// POST /api/courts — create a new court (company admin or super admin)
export async function POST(request) {
  try {
    const session = await getAuthSession();

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    if (!requireRole(session, 'admin')) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }

    const canManage = await isFeatureEnabled('admin.courts.manage', courtAccessContext(session), { strict: true });
    if (!canManage) {
      return NextResponse.json({ error: 'You do not have permission to manage courts' }, { status: 403 });
    }

    const body = await request.json();
    const parsed = parseCourtCreatePayload(body);
    if (parsed.error) return NextResponse.json({ error: parsed.error }, { status: 400 });
    await connectDB();
    const court = await Court.create({ ...parsed.value, owner: session.user.id });

    return NextResponse.json(court, { status: 201 });
  } catch (error) {
    console.error('POST /api/courts error:', error);
    return NextResponse.json({ error: 'Failed to create court' }, { status: 500 });
  }
}
