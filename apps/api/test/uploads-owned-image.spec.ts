import { UploadsService } from "../src/admin/uploads.service";

describe("UploadsService: only our own uploads may be deleted", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env = { ...env, CLOUDINARY_URL: "cloudinary://key:secret@qa-cloud", CLOUDINARY_UPLOAD_FOLDER: "manifestacije/events" };
  });
  afterAll(() => { process.env = env; });
  const uploads = new UploadsService();

  it("accepts an image in our cloud and our event folder", () => {
    expect(uploads.ownedPublicId("https://res.cloudinary.com/qa-cloud/image/upload/v1712/manifestacije/events/abc123.jpg")).toBe("manifestacije/events/abc123");
    expect(uploads.ownedPublicId("https://res.cloudinary.com/qa-cloud/image/upload/manifestacije/events/x.webp")).toBe("manifestacije/events/x");
  });

  it("refuses another cloud, another folder, a transformation, a query, plain http or another host", () => {
    for (const url of [
      "https://res.cloudinary.com/other/image/upload/v1/manifestacije/events/a.jpg",
      "https://res.cloudinary.com/qa-cloud/image/upload/v1/manifestacije/partners/logo.png",
      "https://res.cloudinary.com/qa-cloud/image/upload/w_200/v1/manifestacije/events/a.jpg",
      "https://res.cloudinary.com/qa-cloud/image/upload/v1/manifestacije/events/a.jpg?x=1",
      "http://res.cloudinary.com/qa-cloud/image/upload/v1/manifestacije/events/a.jpg",
      "https://example.com/qa-cloud/image/upload/v1/manifestacije/events/a.jpg",
      "https://res.cloudinary.com/qa-cloud/image/upload/v1/manifestacije/events/../partners/a.jpg",
      "not a url",
    ]) expect(uploads.ownedPublicId(url)).toBeNull();
  });

  it("refuses everything when Cloudinary is not configured", () => {
    process.env = { ...env, CLOUDINARY_URL: "", CLOUDINARY_CLOUD_NAME: "", CLOUDINARY_API_KEY: "", CLOUDINARY_API_SECRET: "" };
    expect(uploads.ownedPublicId("https://res.cloudinary.com/qa-cloud/image/upload/v1/manifestacije/events/a.jpg")).toBeNull();
  });
});
