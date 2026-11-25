export const dynamic = 'force-dynamic';
import { NextResponse } from 'next/server';
import { getAuthSession } from '@/lib/getSession';
import dbConnect from '@/lib/mongodb';
import Booking from '@/models/Booking';
import '@/models/Court';
import '@/models/User';
import {
  bookingAdminAccessError,
  bookingScopeForAdmin,
  operatorPermissionsForCourt,
} from '@/lib/bookings/arenaAccess';

export async function GET(request) {
  try {
    const session = await getAuthSession();
    const accessError = await bookingAdminAccessError(session, 'view');
    if (accessError) return accessError;

    await dbConnect();

    const { searchParams } = new URL(request.url);
    const from = searchParams.get('from');
    const to = searchParams.get('to');
    const status = searchParams.get('status');
    const court = searchParams.get('court');

    const match = await bookingScopeForAdmin(session, 'view');
    if (from || to) {
      match.date = {};
      if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) match.date.$gte = from;
      if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) match.date.$lte = to;
    }
    // Validate status against allowed enum to prevent NoSQL injection
    const allowedStatuses = ['pending', 'confirmed', 'cancelled'];
    if (status && allowedStatuses.includes(status)) match.status = status;
    // Validate court ObjectId format
    if (court && /^[a-fA-F0-9]{24}$/.test(court)) {
      const allowedCourts = match.court?.$in;
      if (allowedCourts && !allowedCourts.some((id) => String(id) === court)) {
        // Keep the tenant scope when a caller supplies another arena's id.
        match._id = { $exists: false };
      } else {
        match.court = court;
      }
    }

    const bookings = await Booking.find(match)
      .populate('court', 'name price_per_hour owner staffAssignments venueName businessName')
      .populate('user', 'name email')
      .sort({ date: -1, start_time: -1 })
      .lean();

    const sanitizedBookings = bookings.map((row) => {
      const operatorPermissions = operatorPermissionsForCourt(row.court, session);
      const safeCourt = row.court
        ? {
            _id: row.court._id,
            name: row.court.name,
            price_per_hour: row.court.price_per_hour,
            venueName: row.court.venueName,
            businessName: row.court.businessName,
          }
        : row.court;
      return { ...row, court: safeCourt, operatorPermissions };
    });

    return NextResponse.json(sanitizedBookings);
  } catch (error) {
    console.error('Admin bookings error:', error);
    return NextResponse.json({ error: 'Failed to fetch bookings' }, { status: 500 });
  }
}
