"use client";

import { useState, useRef, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useSession } from "next-auth/react";
import {
  FaFutbol,
  FaCalendarAlt,
  FaTrophy,
  FaHome,
  FaStar,
  FaUsers,
  FaTachometerAlt,
  FaListAlt,
  FaChartBar,
  FaUserShield,
  FaBookOpen,
  FaKey,
  FaNewspaper,
  FaGamepad,
} from "react-icons/fa";

/* ─── Nav items per role (4-tier) ───────────────────── */
const USER_ITEMS = [
  { href: "/", icon: FaHome, label: "Home", color: "#22c55e" },
  { href: "/book", icon: FaFutbol, label: "Book", color: "#22c55e" },
  { href: "/bookings", icon: FaCalendarAlt, label: "Bookings", color: "#3b82f6" },
  { href: "/fixtures", icon: FaListAlt, label: "Fixtures", color: "#f97316" },
  { href: "/play", icon: FaGamepad, label: "Play", color: "#eab308" },
  { href: "/news", icon: FaNewspaper, label: "Pulse", color: "#39d98a" },
];

const GUEST_ITEMS = [
  { href: "/", icon: FaHome, label: "Home", color: "#22c55e" },
  { href: "/book", icon: FaFutbol, label: "Book", color: "#22c55e" },
  { href: "/fixtures", icon: FaListAlt, label: "Fixtures", color: "#f97316" },
  { href: "/play", icon: FaGamepad, label: "Play", color: "#eab308" },
  { href: "/news", icon: FaNewspaper, label: "Pulse", color: "#39d98a" },
];

const MANAGER_ITEMS = [
  { href: "/", icon: FaHome, label: "Home", color: "#22c55e" },
  {
    href: "/manager/dashboard",
    icon: FaTachometerAlt,
    label: "HQ",
    color: "#22c55e",
  },
  { href: "/manager/squad", icon: FaUsers, label: "Squad", color: "#3b82f6" },
  {
    href: "/manager/fixtures",
    icon: FaListAlt,
    label: "Fixtures",
    color: "#f97316",
  },
  {
    href: "/tournament/standings",
    icon: FaStar,
    label: "WC Archive",
    color: "#eab308",
  },
  { href: "/news", icon: FaNewspaper, label: "Pulse", color: "#39d98a" },
];

const SECURITY_ITEMS = [
  { href: "/", icon: FaHome, label: "Home", color: "#22c55e" },
  { href: "/admin/bookings", icon: FaCalendarAlt, label: "Check-In", color: "#f97316" },
  { href: "/fixtures", icon: FaListAlt, label: "Fixtures", color: "#f97316" },
  { href: "/news", icon: FaNewspaper, label: "Pulse", color: "#39d98a" },
  { href: "/about", icon: FaBookOpen, label: "About", color: "#22c55e" },
];

const ADMIN_ITEMS = [
  { href: "/", icon: FaHome, label: "Home", color: "#22c55e" },
  {
    href: "/admin/dashboard",
    icon: FaUserShield,
    label: "Dashboard",
    color: "#22c55e",
  },
  {
    href: "/admin/bookings",
    icon: FaCalendarAlt,
    label: "Bookings",
    color: "#a855f7",
  },
  {
    href: "/my-courts",
    icon: FaFutbol,
    label: "My Courts",
    color: "#22c55e",
  },
  {
    href: "/admin/competitions",
    icon: FaTrophy,
    label: "Comps",
    color: "#f97316",
  },
  { href: "/admin/rights", icon: FaKey, label: "Rights", color: "#eab308" },
  {
    href: "/admin/analytics",
    icon: FaChartBar,
    label: "Analytics",
    color: "#06b6d4",
  },
];

export default function BottomNavbar() {
  const [isOpen, setIsOpen] = useState(false);
  const [hoveredIndex, setHoveredIndex] = useState(null);
  const { data: session } = useSession();
  const pathname = usePathname();
  const menuRef = useRef(null);
  const closeTimer = useRef(null);

  const role = session?.user?.activeRole || session?.user?.role;
  const items =
    role === "admin"
      ? ADMIN_ITEMS
      : role === "manager"
        ? MANAGER_ITEMS
        : role === "security_guard"
          ? SECURITY_ITEMS
          : session
            ? USER_ITEMS
            : GUEST_ITEMS;

  const hideNavbar =
    pathname === "/login" ||
    pathname === "/register" ||
    pathname === "/role-select";

  const roleBadge =
    role === "admin"
      ? { label: "ADMIN", color: "#f97316", icon: FaUserShield }
      : role === "manager"
        ? { label: "MANAGER", color: "#3b82f6", icon: FaUsers }
        : role === "security_guard"
          ? { label: "SECURITY", color: "#eab308", icon: FaUserShield }
          : session
            ? { label: "PLAYER", color: "#22c55e", icon: FaFutbol }
            : null;

  useEffect(() => {
    if (isOpen) {
      closeTimer.current = setTimeout(() => setIsOpen(false), 5000);
    }
    return () => clearTimeout(closeTimer.current);
  }, [isOpen]);

  useEffect(() => {
    const handleClick = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  const getScale = (index) => {
    if (hoveredIndex === null) return 1;
    const dist = Math.abs(index - hoveredIndex);
    if (dist === 0) return 1.5;
    if (dist === 1) return 1.25;
    return 1;
  };

  const isActive = (href) => {
    if (href === "/") return pathname === "/";
    if (href.includes("#")) return pathname === href.split("#")[0];
    return pathname === href || pathname?.startsWith(href + "/");
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      setIsOpen(false);
      setHoveredIndex(null);
    }, 0);
    return () => clearTimeout(timer);
  }, [pathname]);

  if (hideNavbar) return null;

  return (
    <div
      ref={menuRef}
      className="pointer-events-none fixed bottom-6 left-1/2 z-90 flex -translate-x-1/2 flex-col items-center md:hidden"
    >
      <AnimatePresence>
        {isOpen && (
          <motion.div
            className="pointer-events-auto mb-3 flex max-w-[calc(100vw-1rem)] items-end gap-1 overflow-x-auto rounded-2xl border border-gray-800 bg-gray-950/95 px-2 py-2 shadow-[0_20px_60px_rgba(0,0,0,0.8)] backdrop-blur-2xl"
            initial={{ opacity: 0, y: 20, scale: 0.85 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 20, scale: 0.85 }}
            transition={{ type: "spring", stiffness: 300, damping: 25 }}
          >
            {items.map((item, i) => {
              const Icon = item.icon;
              const scale = getScale(i);
              const active = isActive(item.href);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  prefetch={false}
                  onMouseEnter={() => setHoveredIndex(i)}
                  onMouseLeave={() => setHoveredIndex(null)}
                  className="flex min-h-[44px] min-w-[64px] flex-col items-center justify-center rounded-lg px-2 py-2 transition-all"
                  style={{
                    color: active ? item.color : "#fff",
                    transform: `scale(${scale})`,
                  }}
                >
                  <Icon size={24} />
                  <span className="mt-0.5 text-sm font-bold tracking-widest uppercase">
                    {item.label}
                  </span>
                </Link>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>

      <motion.button
        onClick={() => setIsOpen((prev) => !prev)}
        className="pointer-events-auto relative flex h-14 w-14 cursor-pointer items-center justify-center rounded-full border border-gray-800 bg-gray-950/95 shadow-[0_10px_40px_rgba(0,0,0,0.6)] backdrop-blur-2xl"
        whileHover={{ scale: 1.1, borderColor: "#22c55e" }}
        whileTap={{ scale: 0.9 }}
        aria-label={isOpen ? "Close navigation" : "Open navigation"}
        aria-expanded={isOpen}
      >
        <FaFutbol
          size={22}
          className={isOpen ? "text-yellow-500" : "text-gray-400"}
        />

        {!isOpen && (
          <motion.div
            className="absolute inset-0 rounded-full border-2 border-yellow-600/30"
            animate={{ scale: [1, 1.4, 1], opacity: [0.5, 0, 0.5] }}
            transition={{ duration: 2.5, repeat: Infinity }}
          />
        )}

        {roleBadge && !isOpen && (
          <motion.span
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            className="pointer-events-none absolute -top-6 left-1/2 -translate-x-1/2 rounded px-1.5 py-0.5 text-[10px] font-black tracking-widest uppercase"
            style={{
              color: roleBadge.color,
              background: `${roleBadge.color}18`,
              border: `1px solid ${roleBadge.color}40`,
            }}
          >
            {roleBadge.label}
          </motion.span>
        )}
      </motion.button>

      <AnimatePresence>
        {!isOpen && (
          <motion.span
            className="pointer-events-none absolute -top-7 left-1/2 max-w-[8rem] -translate-x-1/2 rounded-lg border border-yellow-600/20 bg-gray-950/90 px-2 py-1 text-center text-[8px] font-black tracking-widest text-yellow-500 uppercase"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 0 }}
            whileHover={{ opacity: 1, y: 0 }}
          >
            Navigate
          </motion.span>
        )}
      </AnimatePresence>
    </div>
  );
}

