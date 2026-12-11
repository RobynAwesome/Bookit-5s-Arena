export const dynamic = 'force-dynamic';
import { NextResponse } from 'next/server';
import { getAuthSession } from '@/lib/getSession';
import { isSuperAdmin, requireRole } from '@/lib/roles';
import { bookingAdminAccessError, bookingScopeForAdmin } from '@/lib/bookings/arenaAccess';
import connectDB from '@/lib/mongodb';
import Booking from '@/models/Booking';
import Court from '@/models/Court';
import User from '@/models/User';

export async function GET(request) {
  try {
    const session = await getAuthSession();

    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
    }

    if (!requireRole(session, 'admin')) {
      return NextResponse.json({ error: 'Admins only' }, { status: 403 });
    }

    const accessError = await bookingAdminAccessError(session, 'view');
    if (accessError) return accessError;

    await connectDB();

    const { searchParams } = new URL(request.url);
    const from = searchParams.get('from');
    const to = searchParams.get('to');
    const statusFilter = searchParams.get('status');

    const today = new Date().toISOString().split('T')[0];

    const scope = await bookingScopeForAdmin(session, 'view');
    const courtScope = scope.court ? { _id: scope.court } : {};
    const match = { ...scope, status: { $ne: 'cancelled' } };
    // Validate date formats to prevent injection
    if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) match.date = { ...match.date, $gte: from };
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) match.date = { ...match.date, $lte: to };
    // Only allow known status filters
    if (statusFilter === 'upcoming') match.date = { ...match.date, $gte: today };
    if (statusFilter === 'past') match.date = { ...match.date, $lt: today };

    // Build last-7-days range for revenue trend
    const last7 = Array.from({ length: 7 }, (_, i) => {
      const d = new Date();
      d.setDate(d.getDate() - (6 - i));
      return d.toISOString().split('T')[0];
    });

    const [
      totalBookings,
      revenueResult,
      courts,
      upcomingBookings,
      mostBooked,
      courtBreakdown,
      statusBreakdown,
      recentBookings,
      totalUsers,
      revenueLast7,
      cancelledCount,
      hourBreakdown,
    ] = await Promise.all([
      Booking.countDocuments(match),
      Booking.aggregate([
        { $match: match },
        { $group: { _id: null, total: { $sum: '$total_price' } } },
      ]),
      Court.countDocuments(courtScope),
      Booking.countDocuments({ ...scope, date: { $gte: today }, status: { $ne: 'cancelled' } }),
      Booking.aggregate([
        { $match: match },
        { $group: { _id: '$court', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 1 },
      ]),
      Booking.aggregate([
        { $match: match },
        { $group: { _id: '$court', bookings: { $sum: 1 }, revenue: { $sum: '$total_price' } } },
        { $sort: { bookings: -1 } },
      ]),
      // Status breakdown (all bookings in scope, no date filter)
      Booking.aggregate([
        { $match: scope },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      // Recent 5 bookings in scope
      Booking.find(scope)
        .sort({ createdAt: -1 })
        .limit(5)
        .populate('court', 'name')
        .populate('user', 'name email'),
      // Total registered users (Super Admin only)
      isSuperAdmin(session.user.email) ? User.countDocuments() : null,
      // Revenue per day for last 7 days
      Booking.aggregate([
        { $match: { ...scope, date: { $gte: last7[0] }, status: { $ne: 'cancelled' } } },
        { $group: { _id: '$date', revenue: { $sum: '$total_price' }, bookings: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]),
      // Cancelled count
      Booking.countDocuments({ ...scope, status: 'cancelled' }),
      // Hour breakdown (peak hours)
      Booking.aggregate([
        { $match: { ...scope, status: { $ne: 'cancelled' } } },
        { $project: { hour: { $substr: ['$start_time', 0, 2] } } },
        { $group: { _id: '$hour', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 5 },
      ]),
    ]);

    const totalRevenue = revenueResult[0]?.total ?? 0;
    const avgBookingValue = totalBookings > 0 ? Math.round(totalRevenue / totalBookings) : 0;

    // Merge revenue trend with all 7 days (fill gaps with 0)
    const revenueTrend = last7.map((date) => {
      const found = revenueLast7.find((r) => r._id === date);
      return { date, revenue: found?.revenue ?? 0, bookings: found?.bookings ?? 0 };
    });

    // Efficiently calculate payment metrics using targeted counts instead of .find({}).lean()
    const [
      paidCount,
      unpaidConfirmed,
      refundedCount,
      paidRevenueResult
    ] = await Promise.all([
      Booking.countDocuments({ ...scope, paymentStatus: 'paid' }),
      Booking.countDocuments({ ...scope, status: 'confirmed', paymentStatus: { $ne: 'paid' } }),
      Booking.countDocuments({ ...scope, paymentStatus: 'refunded' }),
      Booking.aggregate([
        { $match: { ...scope, paymentStatus: 'paid' } },
        { $group: { _id: null, total: { $sum: '$total_price' } } }
      ])
    ]);

    const paidRevenue = paidRevenueResult[0]?.total ?? 0;
    const courtRows = await Court.find({ _id: { $in: courtBreakdown.map((row) => row._id) } })
      .select('name')
      .lean();
    const courtNames = new Map(courtRows.map((court) => [String(court._id), court.name]));
    const withCourtName = (row) => ({ ...row, name: courtNames.get(String(row._id)) || 'Unknown' });

    // Format status breakdown as object
    const statusCounts = { confirmed: 0, pending: 0, cancelled: 0 };
    statusBreakdown.forEach((s) => {
      if (s._id in statusCounts) statusCounts[s._id] = s.count;
    });
    statusCounts.cancelled = cancelledCount;

    // Format recent bookings
    const recentBookingsList = recentBookings.map((b) => ({
      _id: b._id,
      courtName: b.court?.name ?? 'Unknown',
      userName: b.user?.name ?? 'Guest',
      date: b.date,
      start_time: b.start_time,
      total_price: b.total_price,
      status: b.status,
      paymentStatus: b.paymentStatus,
      createdAt: b.createdAt,
    }));

    return NextResponse.json({
      totalBookings,
      totalRevenue,
      totalCourts: courts,
      upcomingBookings,
      mostBookedCourt: mostBooked[0] ? withCourtName(mostBooked[0]) : null,
      courtBreakdown: courtBreakdown.map(withCourtName),
      avgBookingValue,
      totalUsers,
      revenueTrend,
      statusCounts,
      recentBookings: recentBookingsList,
      peakHours: hourBreakdown.map((h) => ({ hour: `${h._id}:00`, count: h.count })),
      paidCount,
      unpaidConfirmed,
      refundedCount,
      paidRevenue,
    });
  } catch (error) {
    console.error('GET /api/admin/stats error:', error);
    return NextResponse.json({ error: 'Failed to fetch stats' }, { status: 500 });
  }
}
