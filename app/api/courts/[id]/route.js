export const dynamic = 'force-dynamic';
import { NextResponse } from 'next/server';
import { getAuthSession } from '@/lib/getSession';
import { isSuperAdmin, requireRole } from '@/lib/roles';
import { isFeatureEnabled } from '@/lib/features';
import connectDB from '@/lib/mongodb';
import Booking from '@/models/Booking';
import Court from '@/models/Court';

function courtAccessContext(session) {
  return {
    userId: session.user.id,
    activeRole: session.user.activeRole,
    email: session.user.email,
  };
}

function hasDelegatedCourtManage(session, court) {
  if (!session?.user?.id) return false;
  if (!['admin', 'security_guard'].includes(session.user.activeRole)) return false;
  return (court.staffAssignments || []).some(
    (entry) => String(entry.user) === String(session.user.id) && (entry.scopes || []).includes('courts.manage')
  );
}

function canMutateCourt(session, court) {
  if (isSuperAdmin(session?.user?.email)) return true;
  if (requireRole(session, 'admin') && court.owner && court.owner.toString() === session.user.id) return true;
  return hasDelegatedCourtManage(session, court);
}

function canDeleteOrAdministerStaff(session, court) {
  if (isSuperAdmin(session?.user?.email)) return true;
  return Boolean(requireRole(session, 'admin') && court.owner && court.owner.toString() === session.user.id);
}

// GET /api/courts/:id — fetch a single court (active public or operator-authorized)
export async function GET(request, { params }) {
  try {
    const { id } = await params;

    // Validate ObjectId format
    if (!/^[a-fA-F0-9]{24}$/.test(id)) {
      return NextResponse.json({ error: 'Invalid court ID' }, { status: 400 });
    }

    await connectDB();
    const court = await Court.findById(id).lean();

    if (!court) {
      return NextResponse.json({ error: 'Court not found' }, { status: 404 });
    }

    let session = null;
    try {
      session = await getAuthSession();
    } catch {
      session = null;
    }
    const isOperator = Boolean(session?.user?.id && canMutateCourt(session, court));

    if (court.active === false && !isOperator) {
      return NextResponse.json({ error: 'Court not found' }, { status: 404 });
    }

    if (!isOperator) {
      const publicCourt = { ...court };
      delete publicCourt.contactEmail;
      delete publicCourt.staffAssignments;
      return NextResponse.json(publicCourt, { status: 200 });
    }

    return NextResponse.json(court, { status: 200, headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    console.error('GET /api/courts/:id error:', error);
    return NextResponse.json({ error: 'Failed to fetch court' }, { status: 500 });
  }
}

// PUT /api/courts/:id — update a court (owning company admin or super admin)
export async function PUT(request, { params }) {
  try {
    const { id } = await params;

    // Validate ObjectId format
    if (!/^[a-fA-F0-9]{24}$/.test(id)) {
      return NextResponse.json({ error: 'Invalid court ID' }, { status: 400 });
    }

    const session = await getAuthSession();

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'You must be logged in' }, { status: 401 });
    }

    await connectDB();
    const court = await Court.findById(id);

    if (!court) {
      return NextResponse.json({ error: 'Court not found' }, { status: 404 });
    }

    if (!canMutateCourt(session, court)) {
      return NextResponse.json({ error: 'You are not authorised to edit this court' }, { status: 403 });
    }

    const canManage = await isFeatureEnabled('admin.courts.manage', courtAccessContext(session), { strict: true });
    if (!canManage) {
      return NextResponse.json({ error: 'You do not have permission to manage courts' }, { status: 403 });
    }

    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'A court details object is required' }, { status: 400 });
    }

    // Whitelist & validate allowed fields to prevent mass-assignment (e.g. overwriting `owner`)
    const sanitised = {};
    if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 100) {
        return NextResponse.json({ error: 'Enter a valid court name (1-100 characters)' }, { status: 400 });
      }
      sanitised.name = name;
    }

    const requestedPrice = body.price_per_hour !== undefined ? body.price_per_hour : body.pricePerHour;
    if (requestedPrice !== undefined) {
      const parsedPrice = requestedPrice === '' || requestedPrice === null ? Number.NaN : Number(requestedPrice);
      if (!Number.isFinite(parsedPrice) || parsedPrice <= 0) {
        return NextResponse.json({ error: 'Enter a positive hourly price' }, { status: 400 });
      }
      sanitised.price_per_hour = parsedPrice;
    }

    if (body.capacity !== undefined) {
      const capacity = Number(body.capacity);
      if (!Number.isInteger(capacity) || capacity <= 0) {
        return NextResponse.json({ error: 'Capacity must be a positive whole number' }, { status: 400 });
      }
      sanitised.capacity = capacity;
    }

    if (body.sortOrder !== undefined) {
      const sortOrder = Number(body.sortOrder);
      if (!Number.isInteger(sortOrder) || sortOrder < 0) {
        return NextResponse.json({ error: 'Sort order must be zero or a positive whole number' }, { status: 400 });
      }
      sanitised.sortOrder = sortOrder;
    }

    if (body.amenities !== undefined) {
      sanitised.amenities = Array.isArray(body.amenities)
        ? body.amenities.filter((item) => typeof item === 'string').join(', ')
        : typeof body.amenities === 'string' ? body.amenities.trim() : '';
    }

    if (body.description !== undefined && typeof body.description === 'string') {
      sanitised.description = body.description.trim();
    }
    if (body.address !== undefined && typeof body.address === 'string') {
      sanitised.address = body.address.trim();
    }
    if (body.availability !== undefined && typeof body.availability === 'string') {
      sanitised.availability = body.availability.trim();
    }
    if (body.location !== undefined && body.location && typeof body.location === 'object' && !Array.isArray(body.location)) {
      sanitised.location = body.location;
    }
    if (body.image !== undefined && typeof body.image === 'string') {
      sanitised.image = body.image.trim() || 'court-default.jpg';
    }
    if (body.businessName !== undefined) {
      if (typeof body.businessName !== 'string' || body.businessName.trim().length > 100) {
        return NextResponse.json({ error: 'Enter a valid business name (max 100 characters)' }, { status: 400 });
      }
      sanitised.businessName = body.businessName.trim();
    }
    if (body.venueName !== undefined) {
      if (typeof body.venueName !== 'string' || body.venueName.trim().length > 100) {
        return NextResponse.json({ error: 'Enter a valid venue name (max 100 characters)' }, { status: 400 });
      }
      sanitised.venueName = body.venueName.trim();
    }
    if (body.contactEmail !== undefined) {
      const contactEmail = typeof body.contactEmail === 'string' ? body.contactEmail.trim().toLowerCase() : '';
      if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
        return NextResponse.json({ error: 'Enter a valid venue contact email' }, { status: 400 });
      }
      sanitised.contactEmail = contactEmail;
    }
    if (body.active !== undefined) {
      if (typeof body.active !== 'boolean') {
        return NextResponse.json({ error: 'Active status must be a boolean' }, { status: 400 });
      }
      sanitised.active = body.active;
      sanitised.retiredAt = body.active ? null : new Date();
    }

    const updatedCourt = await Court.findByIdAndUpdate(id, sanitised, {
      returnDocument: 'after',
      runValidators: true,
    });

    return NextResponse.json(updatedCourt, { status: 200 });
  } catch (error) {
    console.error('PUT /api/courts/:id error:', error);
    return NextResponse.json({ error: 'Failed to update court' }, { status: 500 });
  }
}

// DELETE /api/courts/:id — retire or delete a court (owning company admin or super admin)
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;

    // Validate ObjectId format
    if (!/^[a-fA-F0-9]{24}$/.test(id)) {
      return NextResponse.json({ error: 'Invalid court ID' }, { status: 400 });
    }

    const session = await getAuthSession();

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'You must be logged in' }, { status: 401 });
    }

    await connectDB();
    const court = await Court.findById(id);

    if (!court) {
      return NextResponse.json({ error: 'Court not found' }, { status: 404 });
    }

    if (!canDeleteOrAdministerStaff(session, court)) {
      return NextResponse.json({ error: 'You are not authorised to delete this court' }, { status: 403 });
    }

    const canManage = await isFeatureEnabled('admin.courts.manage', courtAccessContext(session), { strict: true });
    if (!canManage) {
      return NextResponse.json({ error: 'You do not have permission to manage courts' }, { status: 403 });
    }

    const hasBookings = Boolean(await Booking.exists({ court: court._id }));
    const retireOnly = new URL(request.url).searchParams.get('retire') === 'true';

    if (hasBookings || retireOnly) {
      court.active = false;
      court.retiredAt = new Date();
      await court.save();
      return NextResponse.json(
        { message: 'Court retired; historical reservations preserved', retired: true, court },
        { status: 200 }
      );
    }

    await court.deleteOne();

    return NextResponse.json({ message: 'Court deleted successfully', retired: false }, { status: 200 });
  } catch (error) {
    console.error('DELETE /api/courts/:id error:', error);
    return NextResponse.json({ error: 'Failed to delete court' }, { status: 500 });
  }
}
