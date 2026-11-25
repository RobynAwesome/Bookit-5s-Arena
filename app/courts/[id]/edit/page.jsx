'use client';

import { useEffect, useState } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter, useParams } from 'next/navigation';
import Link from 'next/link';
import Heading from '@/components/Heading';
import { FaFutbol } from 'react-icons/fa';
import { isSuperAdmin } from '@/lib/roles';

const EditCourtPage = () => {
  const { data: session, status } = useSession();
  const router = useRouter();
  const { id } = useParams();

  const [loading, setLoading] = useState(false);
  const [fetching, setFetching] = useState(true);
  const [error, setError] = useState('');
  const [staffAssignments, setStaffAssignments] = useState([]);
  const [staffEmail, setStaffEmail] = useState('');
  const [staffScopes, setStaffScopes] = useState(['bookings.view', 'bookings.confirm']);
  const [grantSecurityRole, setGrantSecurityRole] = useState(true);
  const [staffBusy, setStaffBusy] = useState(false);
  const [staffError, setStaffError] = useState('');
  const [staffSupported, setStaffSupported] = useState(false);

  const canManageCourts =
    session?.user?.activeRole === 'admin' ||
    session?.user?.activeRole === 'security_guard' ||
    isSuperAdmin(session?.user?.email);

  const [form, setForm] = useState({
    name: '',
    description: '',
    address: '',
    capacity: 10,
    amenities: '',
    availability: '',
    price_per_hour: '',
    image: '',
    businessName: '',
    venueName: '',
    contactEmail: '',
    active: true,
  });

  useEffect(() => {
    if (status === 'unauthenticated') {
      router.replace(`/login?callbackUrl=/courts/${id}/edit`);
    }
  }, [status, router, id]);

  useEffect(() => {
    if (status !== 'authenticated' || !canManageCourts) return;
    const fetchCourt = async () => {
      try {
        const res = await fetch(`/api/courts/${id}`);
        if (!res.ok) throw new Error('Court not found');
        const data = await res.json();
        setForm({
          name: data.name ?? '',
          description: data.description ?? '',
          address: data.address ?? '',
          capacity: data.capacity ?? 10,
          amenities: data.amenities ?? '',
          availability: data.availability ?? '',
          price_per_hour: data.price_per_hour ?? '',
          image: data.image ?? '',
          businessName: data.businessName ?? '',
          venueName: data.venueName ?? '',
          contactEmail: data.contactEmail ?? '',
          active: data.active !== false,
        });

        const staffRes = await fetch(`/api/courts/${id}/staff`);
        if (staffRes.ok) {
          const staffData = await staffRes.json();
          setStaffAssignments(staffData.staffAssignments || []);
          setStaffSupported(true);
        }
      } catch {
        setError('Could not load court details.');
      } finally {
        setFetching(false);
      }
    };

    if (id) fetchCourt();
  }, [id, status, canManageCourts]);

  const toggleStaffScope = (scope) => {
    setStaffScopes((prev) =>
      prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope]
    );
  };

  const handleAssignStaff = async (e) => {
    e.preventDefault();
    setStaffBusy(true);
    setStaffError('');
    try {
      const res = await fetch(`/api/courts/${id}/staff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: staffEmail,
          scopes: staffScopes,
          grantSecurityRole,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setStaffError(data.error || 'Failed to assign staff.');
        return;
      }
      setStaffAssignments(data.staffAssignments || []);
      setStaffEmail('');
    } catch {
      setStaffError('Network error while assigning staff.');
    } finally {
      setStaffBusy(false);
    }
  };

  const handleRemoveStaff = async (userId) => {
    setStaffBusy(true);
    setStaffError('');
    try {
      const res = await fetch(`/api/courts/${id}/staff?userId=${encodeURIComponent(userId)}`, {
        method: 'DELETE',
      });
      const data = await res.json();
      if (!res.ok) {
        setStaffError(data.error || 'Failed to remove staff.');
        return;
      }
      setStaffAssignments(data.staffAssignments || []);
    } catch {
      setStaffError('Network error while removing staff.');
    } finally {
      setStaffBusy(false);
    }
  };

  const handleChange = (e) => {
    const { name, value } = e.target;
    setForm((prev) => ({ ...prev, [name]: value }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');

    if (!form.name || !form.description || !form.address || !form.price_per_hour) {
      setError('Please fill in all required fields.');
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`/api/courts/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...form,
          price_per_hour: Number(form.price_per_hour),
          capacity: Number(form.capacity),
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Failed to update court. Please try again.');
        return;
      }

      router.push('/my-courts');
    } catch {
      setError('Network error. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  if (status === 'authenticated' && !canManageCourts) {
    return (
      <div className="min-h-screen bg-gray-950 flex items-center justify-center px-4">
        <div className="bg-gray-900 border border-gray-800 rounded-2xl p-8 max-w-md w-full text-center space-y-4">
          <h1 className="text-xl font-black uppercase tracking-widest text-white">Company / Admin Role Required</h1>
          <p className="text-sm text-gray-400">
            Switch to your Admin role to edit your company&apos;s courts.
          </p>
          <Link
            href={`/role-select?next=/courts/${id}/edit`}
            className="inline-flex items-center justify-center px-5 py-2.5 rounded-xl text-xs font-black uppercase tracking-widest text-white bg-green-600 hover:bg-green-500 transition"
          >
            Switch Role
          </Link>
        </div>
      </div>
    );
  }

  if (status === 'loading' || fetching) {
    return <div className="min-h-screen bg-gray-950 text-center py-16 text-gray-400">Loading court details...</div>;
  }

  const inputClass =
    'bg-gray-800 border border-gray-700 text-white rounded-xl px-4 py-3 focus:ring-2 focus:ring-green-500 focus:border-transparent outline-none w-full placeholder-gray-500';
  const labelClass = 'block text-gray-300 uppercase tracking-widest text-xs mb-2 font-semibold';

  return (
    <div className="min-h-screen bg-gray-950 px-4 py-12">
      <div className="max-w-2xl mx-auto">
        <Heading title="Edit Court" />
        <div className="bg-gray-900 border border-gray-800 rounded-2xl p-8 mt-4">
          <h2 className="text-xl font-bold text-white uppercase tracking-widest mb-6 flex items-center gap-2">
            <FaFutbol className="text-green-500" /> Court Details
          </h2>

          {error && (
            <div role="alert" className="mb-4 p-4 bg-red-950 border border-red-800 rounded-xl text-red-400 text-sm">
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
              <div className="sm:col-span-2">
                <label className={labelClass}>
                  Court Name <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  name="name"
                  value={form.name}
                  onChange={handleChange}
                  required
                  className={inputClass}
                />
              </div>

              <div className="sm:col-span-2">
                <label className={labelClass}>
                  Description <span className="text-red-400">*</span>
                </label>
                <textarea
                  name="description"
                  value={form.description}
                  onChange={handleChange}
                  required
                  rows={3}
                  className={inputClass}
                />
              </div>

              <div className="sm:col-span-2">
                <label className={labelClass}>
                  Address <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  name="address"
                  value={form.address}
                  onChange={handleChange}
                  required
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>
                  Price per Hour (R) <span className="text-red-400">*</span>
                </label>
                <input
                  type="number"
                  name="price_per_hour"
                  value={form.price_per_hour}
                  onChange={handleChange}
                  required
                  min="1"
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>
                  Capacity (players)
                </label>
                <input
                  type="number"
                  name="capacity"
                  value={form.capacity}
                  onChange={handleChange}
                  min="2"
                  className={inputClass}
                />
              </div>

              <div className="sm:col-span-2">
                <label className={labelClass}>
                  Availability Hours
                </label>
                <input
                  type="text"
                  name="availability"
                  value={form.availability}
                  onChange={handleChange}
                  placeholder="e.g. 10:00 AM - 22:00 PM"
                  className={inputClass}
                />
              </div>

              <div className="sm:col-span-2">
                <label className={labelClass}>
                  Amenities
                </label>
                <input
                  type="text"
                  name="amenities"
                  value={form.amenities}
                  onChange={handleChange}
                  placeholder="e.g. Floodlights, Change rooms, Secure Parking"
                  className={inputClass}
                />
              </div>

              <div className="sm:col-span-2">
                <label className={labelClass}>
                  Image Filename
                </label>
                <input
                  type="text"
                  name="image"
                  value={form.image}
                  onChange={handleChange}
                  placeholder="e.g. court-1.jpg"
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>Business Name</label>
                <input
                  type="text"
                  name="businessName"
                  value={form.businessName}
                  onChange={handleChange}
                  placeholder="e.g. Hellenic FC"
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>Venue Name</label>
                <input
                  type="text"
                  name="venueName"
                  value={form.venueName}
                  onChange={handleChange}
                  placeholder="e.g. Milnerton North Venue"
                  className={inputClass}
                />
              </div>

              <div className="sm:col-span-2">
                <label className={labelClass}>Venue Booking Inbox Email</label>
                <input
                  type="email"
                  name="contactEmail"
                  value={form.contactEmail}
                  onChange={handleChange}
                  placeholder="bookings@yourvenue.example"
                  className={inputClass}
                />
              </div>

              <div className="sm:col-span-2 flex items-center gap-3 rounded-xl border border-gray-800 bg-gray-800/50 px-4 py-3">
                <input
                  id="court-active-toggle"
                  type="checkbox"
                  checked={Boolean(form.active)}
                  onChange={(e) => setForm((prev) => ({ ...prev, active: e.target.checked }))}
                  className="h-4 w-4 accent-green-500"
                />
                <label htmlFor="court-active-toggle" className="text-sm text-gray-200 font-semibold">
                  Court active and bookable online
                </label>
              </div>
            </div>

            <div className="pt-2 flex gap-3">
              <button
                type="button"
                onClick={() => router.push('/my-courts')}
                className="flex-1 py-3 px-4 bg-gray-800 border border-gray-700 rounded-xl text-sm font-semibold text-gray-300 hover:bg-gray-700 transition"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={loading}
                className="flex-1 flex justify-center py-3 px-4 rounded-xl text-sm font-bold text-white uppercase tracking-widest bg-green-600 hover:bg-green-500 disabled:opacity-50 disabled:cursor-not-allowed transition"
              >
                {loading ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </form>

          {staffSupported && (
            <div className="mt-10 border-t border-gray-800 pt-8 space-y-5">
              <div>
                <h3 className="text-base font-black uppercase tracking-widest text-white">
                  Venue Staff Access
                </h3>
                <p className="text-xs text-gray-400 mt-1">
                  Assign registered staff accounts to check in players, mark cash payments, or manage this court.
                </p>
              </div>

              {staffError && (
                <div role="alert" className="p-3 bg-red-950 border border-red-800 rounded-xl text-red-400 text-xs">
                  {staffError}
                </div>
              )}

              <form onSubmit={handleAssignStaff} className="space-y-4 bg-gray-800/40 border border-gray-800 rounded-xl p-4">
                <div>
                  <label className={labelClass}>Staff Account Email</label>
                  <input
                    type="email"
                    value={staffEmail}
                    onChange={(e) => setStaffEmail(e.target.value)}
                    required
                    placeholder="staff@yourvenue.example"
                    className={inputClass}
                  />
                </div>

                <div>
                  <p className={labelClass}>Venue Permissions</p>
                  <div className="flex flex-wrap gap-2">
                    {[
                      { key: 'bookings.view', label: 'View Bookings' },
                      { key: 'bookings.confirm', label: 'Confirm / Cancel' },
                      { key: 'bookings.payment', label: 'Mark Paid' },
                      { key: 'courts.manage', label: 'Edit Court' },
                    ].map((item) => (
                      <label
                        key={item.key}
                        className="flex items-center gap-2 rounded-lg border border-gray-700 bg-gray-900 px-3 py-2 text-xs text-gray-200 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={staffScopes.includes(item.key)}
                          onChange={() => toggleStaffScope(item.key)}
                          className="accent-green-500"
                        />
                        {item.label}
                      </label>
                    ))}
                  </div>
                </div>

                <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={grantSecurityRole}
                    onChange={(e) => setGrantSecurityRole(e.target.checked)}
                    className="accent-purple-500"
                  />
                  Grant Security Check-In role if account is player-only
                </label>

                <button
                  type="submit"
                  disabled={staffBusy || staffScopes.length === 0}
                  className="px-4 py-2.5 rounded-xl bg-green-600 hover:bg-green-500 text-xs font-black uppercase tracking-widest text-white disabled:opacity-50 transition"
                >
                  {staffBusy ? 'Saving...' : 'Assign Venue Staff'}
                </button>
              </form>

              {staffAssignments.length > 0 && (
                <div className="space-y-2">
                  {staffAssignments.map((entry) => (
                    <div
                      key={entry.userId}
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-gray-800 bg-gray-800/50 px-4 py-3"
                    >
                      <div>
                        <p className="text-sm font-bold text-white">{entry.name || entry.email}</p>
                        <p className="text-xs text-gray-400">{entry.email}</p>
                        <p className="text-[11px] text-green-400 mt-1">{(entry.scopes || []).join(', ')}</p>
                      </div>
                      <button
                        type="button"
                        disabled={staffBusy}
                        onClick={() => handleRemoveStaff(entry.userId)}
                        className="px-3 py-1.5 rounded-lg bg-red-950 border border-red-900 text-xs font-bold text-red-400 hover:bg-red-900/50 disabled:opacity-50"
                      >
                        Revoke
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default EditCourtPage;
