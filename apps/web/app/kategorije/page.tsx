import { redirect } from "next/navigation";

// There is no category index page; /kategorije/[slug] is the real listing.
// Hand-edited or crawled parent URLs go to the full listing instead of a 404.
// redirect() answers 307 (temporary) on purpose: if an index page is ever
// added, clients and search engines must not have cached this as permanent.
export default function CategoriesIndexRedirect(): never {
  redirect("/eventi");
}
