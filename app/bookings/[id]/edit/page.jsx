'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { FaArrowLeft } from 'react-icons/fa';
import {
  formatBookingTimeLabel,
  getAllowedStartTimes,
  normalizeDuration,
} from '@/lib/bookingSlots';

const EditBookingPage = () => {
  const { id } = useParams();
  const router = useRouter();
  const [booking, setBooking] = useState(null);
  const [date, setDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [duration, setDuration] = useState(1);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const slotOptions = getAllowedStartTimes(duration);

  useEffect(() => {
    fetch(`/api/bookings/${id}`)
      .then((res) => res.json())
      .then((data) => {
        setBooking(data);
        setDate(data.date);
        setStartTime(data.start_time);
        setDuration(normalizeDuration(data.duration));
        setLoading(false);
      });
  }, [id]);

  const handleDurationChange = (nextDuration) => {
    const safeDuration = normalizeDuration(nextDuration);
    setDuration(safeDuration);

    const nextOptions = getAllowedStartTimes(safeDuration);
    if (!nextOptions.some((option) => option.value === startTime)) {
      setStartTime(nextOptions[0]?.value || '');
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');

    const res = await fetch(`/api/bookings/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date, start_time: startTime, duration: Number(duration) }),
    });

    const data = await res.json();

    if (!res.ok) {
      setError(data.error || 'Failed to update booking');
      setSaving(false);
      return;
    }

    router.push(`/bookings/${id}`);
  };

  if (loading) return <div className="min-h-screen bg-gray-950 text-center py-16 text-gray-400">Loading...</div>;

  const courtName = booking?.court?.name ?? 'Court';
  const inputClass =
    'bg-gray-800 border border-gray-700 text-white rounded-xl px-3 py-2.5 text-sm focus:ring-2 focus:ring-green-500 focus:border-transparent outline-none w-full';

  return (
    <div className="min-h-screen bg-gray-950 px-4 py-10 text-white">
      <div className="max-w-2xl mx-auto">
        <Link href={`/bookings/${id}`} className="inline-flex items-center gap-1 text-sm text-gray-400 hover:text-green-400 mb-6 transition-colors">
          <FaArrowLeft className="text-xs" /> Back to Booking
        </Link>

        <h1 className="text-3xl font-black uppercase tracking-widest text-white mb-1" style={{ fontFamily: 'Impact, Arial Black, sans-serif' }}>
          Edit Booking
        </h1>
        <p className="text-sm text-gray-400 mb-6">{courtName}</p>
        <hr className="border-gray-800 mb-6" />

        <form onSubmit={handleSubmit} className="bg-gray-900 border border-gray-800 shadow-2xl rounded-2xl p-6 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-bold uppercase tracking-widest text-gray-400">Date</label>
              <input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                onClick={(e) => { try { e.currentTarget.showPicker?.(); } catch {} }}
                style={{ colorScheme: 'dark' }}
                required
                className={`${inputClass} cursor-pointer`}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-bold uppercase tracking-widest text-gray-400">Start Time</label>
              <select
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
                required
                className={inputClass}
              >
                <option value="">Select an hourly slot</option>
                {slotOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-bold uppercase tracking-widest text-gray-400">Duration</label>
              <select
                value={duration}
                onChange={(e) => handleDurationChange(e.target.value)}
                className={inputClass}
              >
                {[1, 2, 3].map((h) => (
                  <option key={h} value={h}>{h} hour{h > 1 ? 's' : ''}</option>
                ))}
              </select>
            </div>
          </div>

          {startTime && (
            <p className="text-xs text-gray-400">
              Selected slot: <span className="font-semibold text-green-400">{formatBookingTimeLabel(startTime)}</span>
            </p>
          )}

          {error && <p role="alert" className="text-sm text-red-400">{error}</p>}

          <p className="text-xs text-gray-400">
            Note: Bookings cannot be edited within 8 hours of the scheduled start time.
            Operating hours are 10:00 AM – 10:00 PM and bookings start on the hour.
          </p>

          <button
            type="submit"
            disabled={saving}
            className="w-full bg-green-600 text-white py-3 rounded-xl text-sm font-black uppercase tracking-widest hover:bg-green-500 disabled:opacity-50 transition"
          >
            {saving ? 'Saving...' : 'Save Changes'}
          </button>
        </form>
      </div>
    </div>
  );
};

export default EditBookingPage;
