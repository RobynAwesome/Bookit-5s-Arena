import Link from 'next/link';
import QuickBookExperience from '@/components/booking/QuickBookExperience';
import connectDB from '@/lib/mongodb';
import Court from '@/models/Court';
import { courtImageUrl, normalizeCourtImageFilename } from '@/lib/courtImage';
import BookingFallback from '@/components/booking/BookingFallback';
import RoleSwitcher from '@/components/RoleSwitcher';
import { getAuthSession } from '@/lib/getSession';
import { isCourtBookingRestricted, COURT_BOOKING_ROLE_MESSAGE } from '@/lib/roles';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: "Book a Court | Five's Arena",
  description: "Choose a Five's Arena court and book directly with Bookit.",
};

async function getCourts() {
  try {
    await connectDB();
    const courts = await Court.find({ active: { $ne: false } })
      .select('-contactEmail -staffAssignments')
      .sort({ sortOrder: 1, createdAt: 1 })
      .lean();
    return {
      courts: courts.map((court) => ({
        id: String(court._id),
        name: court.name,
        price: court.price_per_hour,
        image: normalizeCourtImageFilename(court.image),
      })),
      available: true,
    };
  } catch {
    return { courts: [], available: false };
  }
}

export default async function BookPage({ searchParams }) {
  const session = await getAuthSession().catch(() => null);
  if (isCourtBookingRestricted(session?.user)) {
    return (
      <div className="mx-auto min-h-[70vh] max-w-2xl px-4 py-12 text-white" aria-label="Court booking">
        <div className="rounded-2xl border border-gray-800 bg-gray-900 p-8 text-center space-y-4">
          <h1 className="text-2xl font-black uppercase tracking-widest">Court booking</h1>
          <p className="text-sm text-gray-300">{COURT_BOOKING_ROLE_MESSAGE}</p>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            <RoleSwitcher />
            <Link
              href="/role-select?next=/book"
              className="inline-flex min-h-[44px] items-center justify-center rounded-xl bg-green-600 px-5 py-2.5 text-xs font-black uppercase tracking-widest text-white transition hover:bg-green-500"
            >
              Switch Role
            </Link>
          </div>
        </div>
      </div>
    );
  }
  const params = await searchParams;
  const { courts, available } = await getCourts();

  return (
    <div className="min-h-[70vh] bg-gray-950 px-4 py-8 text-white sm:px-6 lg:px-8">
      <section className="mx-auto max-w-6xl">
        <div className="mb-6 flex items-end justify-between gap-4">
          <div>
            <p className="text-xs font-black uppercase tracking-[0.2em] text-yellow-500">Five&apos;s Arena</p>
            <h1 className="mt-2 text-3xl font-black uppercase tracking-tight sm:text-5xl">Pick your pitch</h1>
          </div>
          <span className="hidden rounded-full border border-white/10 bg-white/5 px-4 py-2 text-xs font-bold text-gray-300 sm:inline-flex">
            Milnerton · Cape Town
          </span>
        </div>

        {courts.length ? (
          <QuickBookExperience initialCourtId={params?.courtId || ''} courts={courts.map((court, index) => ({
            ...court,
            image: courtImageUrl(court.image) || `/images/courts/court-${index + 1}.jpg`,
          }))} />
        ) : (
          <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-8 text-center sm:p-14">
            <p className="text-5xl" aria-hidden="true">⚽</p>
            <h2 className="mt-4 text-xl font-black uppercase">{available ? 'Online booking is not available yet' : 'Booking is temporarily unavailable'}</h2>
            <p className="mt-2 text-sm text-gray-400">No live court inventory is available for booking here right now.</p>
          </div>
        )}
        <BookingFallback />
      </section>
    </div>
  );
}
