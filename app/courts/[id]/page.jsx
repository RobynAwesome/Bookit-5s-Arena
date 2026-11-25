import Link from 'next/link';
import CourtDetailClient from './CourtDetailClient';
import connectDB from '@/lib/mongodb';
import Court from '@/models/Court';
import { getAuthSession } from '@/lib/getSession';
import { isSuperAdmin, requireRole } from '@/lib/roles';

const getCourt = async (id) => {
  try {
    if (!/^[a-fA-F0-9]{24}$/.test(id)) return null;
    await connectDB();
    const court = await Court.findById(id).lean();
    if (!court) return null;
    if (court.active === false) {
      let session = null;
      try {
        session = await getAuthSession();
      } catch {
        session = null;
      }
      const userId = session?.user?.id;
      const isOperator = Boolean(
        userId && (
          isSuperAdmin(session?.user?.email) ||
          (requireRole(session, 'admin') && String(court.owner) === String(userId)) ||
          (['admin', 'security_guard'].includes(session?.user?.activeRole) &&
            (court.staffAssignments || []).some(
              (entry) => String(entry.user) === String(userId) && (entry.scopes || []).includes('courts.manage')
            ))
        )
      );
      if (!isOperator) return null;
    }
    const publicCourt = { ...court };
    delete publicCourt.contactEmail;
    delete publicCourt.staffAssignments;
    return JSON.parse(JSON.stringify(publicCourt));
  } catch (error) {
    console.error('Failed to get court:', error);
    return null;
  }
};

export async function generateMetadata({ params }) {
  const { id } = await params;
  const court = await getCourt(id);
  if (!court) return { title: 'Court Not Found' };
  return {
    title: court.name,
    description: court.description || `View ${court.name} at 5s Arena in Milnerton, Cape Town.`,
  };
}

const CourtPage = async ({ params }) => {
  const { id } = await params;
  const court = await getCourt(id);

  if (!court) {
    return (
      <div className="min-h-screen bg-gray-950 flex items-center justify-center px-6">
        <div className="max-w-lg text-center">
          <span className="mx-auto mb-4 block text-5xl text-gray-700" role="img" aria-label="Football">⚽</span>
          <h1 className="text-2xl font-black text-white uppercase tracking-widest" style={{ fontFamily: 'Impact, Arial Black, sans-serif' }}>
            Court unavailable online
          </h1>
          <p className="mt-4 text-sm leading-6 text-gray-400">
            This URL does not resolve to a court in the current booking inventory. Seed data is not used for booking records.
          </p>
          <Link href="/#courts" className="mt-5 inline-block text-green-400 hover:text-green-300 text-sm">
            ← Back to Courts
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-950 py-10 px-4">
      <div className="max-w-4xl mx-auto">
        <Link href="/" className="inline-flex items-center gap-2 text-gray-400 hover:text-green-400 text-sm mb-8 transition-colors uppercase tracking-wide">
          ‹ Back to Courts
        </Link>
        <div className="bg-gray-900 border border-gray-800 rounded-2xl overflow-hidden shadow-2xl">
          <CourtDetailClient court={court} />
        </div>
      </div>
    </div>
  );
};

export default CourtPage;
