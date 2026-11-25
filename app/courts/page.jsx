import CourtsSection from '@/components/home/CourtsSection';
import connectDB from '@/lib/mongodb';
import { normalizeCourtImageFilename } from '@/lib/courtImage';
import Court from '@/models/Court';
import { courtShowcase } from '@/lib/venueCourtPhotos';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: "Courts | Five's Arena",
  description: "Browse live 5-a-side courts and book directly with Bookit.",
};

async function getCourts() {
  try {
    await connectDB();
    const data = await Court.find({ active: { $ne: false } })
      .select('-contactEmail -staffAssignments')
      .sort({ sortOrder: 1, createdAt: 1 })
      .lean();
    return data.map((doc) => ({
      ...doc,
      image: normalizeCourtImageFilename(doc.image),
      _id: doc._id?.toString?.() ?? String(doc._id),
      owner: doc.owner != null ? String(doc.owner) : undefined,
      createdAt: doc.createdAt?.toISOString?.(),
      updatedAt: doc.updatedAt?.toISOString?.(),
    }));
  } catch (error) {
    console.error('Failed to load courts directory:', error);
    return [];
  }
}

export default async function CourtsPage() {
  const courts = await getCourts();

  return (
    <div className="min-h-screen bg-gray-950">
      <CourtsSection courts={courtShowcase(courts)} />
    </div>
  );
}
