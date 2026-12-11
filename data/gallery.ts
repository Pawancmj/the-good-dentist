export type GalleryItem = {
  id: string;
  title: string;
  description: string;
  image: string;
  alt: string;
  /** True while the item still shows a temporary stock photo. */
  stock: boolean;
};

/**
 * Gallery photographs of The Good Dentist. Items marked `stock: true` still
 * use temporary stock photos (see `public/images/IMAGE_SOURCES.md`) because no
 * suitable real clinic photograph exists for them yet.
 */
export const galleryItems: GalleryItem[] = [
  {
    id: "reception",
    title: "Reception",
    description: "A calm welcome the moment you arrive.",
    image: "/images/gallery/WhatsApp Image 2026-12-11 at 12.55.52 PM.jpeg",
    alt: "The reception desk at The Good Dentist with fresh flowers and patient information",
    stock: false,
  },
  {
    id: "treatment-room",
    title: "Treatment Room",
    description: "Private suites prepared for every visit.",
    image: "/images/gallery/WhatsApp Image 2026-12-11 at 12.55.49 PM (1).jpeg",
    alt: "Treatment room at The Good Dentist with a dental chair and wooden cabinetry",
    stock: false,
  },
  {
    id: "dental-equipment",
    title: "Dental Equipment",
    description: "Modern, well-maintained technology.",
    image: "/images/gallery/WhatsApp Image 2026-12-11 at 12.55.52 PM (1).jpeg",
    alt: "Close-up of the dental chair delivery unit and controls at The Good Dentist",
    stock: false,
  },
  {
    id: "clinic-exterior",
    title: "Clinic Exterior",
    description: "Easy to find, easy to visit.",
    image: "/images/gallery/clinic-exterior.jpg",
    alt: "Stock photo of a modern clinic building exterior, used as a temporary stand-in",
    stock: true,
  },
  {
    id: "team",
    title: "Our Team",
    description: "A coordinated, patient-first clinic team.",
    image: "/images/gallery/team.jpg",
    alt: "Stock photo of a small healthcare team in discussion, used as a temporary stand-in for the clinic team",
    stock: true,
  },
  {
    id: "patient-care",
    title: "Patient Care",
    description: "Thoughtful care at every step.",
    image: "/images/gallery/WhatsApp Image 2026-12-11 at 12.55.51 PM.jpeg",
    alt: "Consultation desk at The Good Dentist where treatment options are discussed",
    stock: false,
  },
];
