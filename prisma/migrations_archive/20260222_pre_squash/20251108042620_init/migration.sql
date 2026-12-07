CREATE TYPE "Role" AS ENUM ('SuperAdmin', 'Admin', 'User');

CREATE TYPE "UserType" AS ENUM ('BRAND', 'REGULAR');

CREATE TYPE "FileType" AS ENUM ('PROFILE_IMAGE', 'BANNER_IMAGE', 'POST_IMAGE', 'POST_VIDEO', 'DOCUMENT');

CREATE TYPE "PresignStatus" AS ENUM ('PENDING', 'READY', 'USED', 'EXPIRED');

CREATE TYPE "ReactionType" AS ENUM ('LIKE', 'DISLIKE');

CREATE TYPE "NotificationType" AS ENUM ('SIGNUP', 'LOGIN', 'COLLECTION_UPLOAD', 'LIKE', 'COMMENT', 'PATCH', 'FOLLOW', 'LOGOUT', 'LOGOUT_ALL');

CREATE TYPE "CommentTarget" AS ENUM ('POST', 'COLLECTION', 'COLLECTION_MEDIA');

CREATE TYPE "CollectionStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

CREATE TYPE "CollectionVisibility" AS ENUM ('PUBLIC', 'PRIVATE');

CREATE TYPE "CollectionType" AS ENUM ('MALE', 'FEMALE', 'EVERYBODY');

CREATE TYPE "AccessState" AS ENUM ('PENDING', 'APPROVED', 'REVOKED');

CREATE TYPE "ContentTarget" AS ENUM ('POST', 'COLLECTION');

CREATE TABLE "User" (
    "_id" UUID NOT NULL,
    "username" TEXT NOT NULL,
    "role" "Role" NOT NULL DEFAULT 'User',
    "type" "UserType" NOT NULL DEFAULT 'REGULAR',
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "password" TEXT NOT NULL,
    "phoneNumber" TEXT,
    "address" TEXT,
    "brandFullName" TEXT,
    "cacNumber" TEXT,
    "tin" TEXT,
    "ceoNin" TEXT,
    "ceoFirstName" TEXT,
    "ceoLastName" TEXT,
    "companyLocation" TEXT,
    "brandDescription" TEXT,
    "brandCountry" TEXT,
    "brandState" TEXT,
    "brandCity" TEXT,
    "brandTags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "brandBusinessType" TEXT,
    "socialInstagram" TEXT,
    "socialFacebook" TEXT,
    "socialTwitter" TEXT,
    "socialWebsite" TEXT,
    "profileImage" TEXT,
    "profileImageId" UUID,
    "bannerImage" TEXT,
    "bannerImageId" UUID,
    "industriNumber" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "isEmailVerified" BOOLEAN NOT NULL DEFAULT false,
    "emailVerificationCode" TEXT,
    "isActive" TEXT NOT NULL DEFAULT 'Active',

    CONSTRAINT "User_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "FileUpload" (
    "_id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "originalName" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "s3Key" TEXT NOT NULL,
    "s3Url" TEXT NOT NULL,
    "fileType" "FileType" NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FileUpload_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "Post" (
    "_id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "content" TEXT,
    "imageIds" UUID[],
    "videoId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "likesCount" INTEGER NOT NULL DEFAULT 0,
    "commentsCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "Post_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "Comment" (
    "_id" UUID NOT NULL,
    "postId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Comment_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "RefreshToken" (
    "_id" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "userAgent" TEXT,
    "ipAddress" TEXT,
    "lastUsedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RefreshToken_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "Like" (
    "_id" UUID NOT NULL,
    "postId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "clientEventId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Like_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "CommentV2" (
    "_id" UUID NOT NULL,
    "targetType" "CommentTarget" NOT NULL,
    "targetId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "parentId" UUID,
    "depth" INTEGER NOT NULL DEFAULT 0,
    "contentRaw" TEXT NOT NULL,
    "contentSanitized" TEXT NOT NULL,
    "likeCount" INTEGER NOT NULL DEFAULT 0,
    "replyCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "editedAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "CommentV2_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "CommentV2Like" (
    "_id" UUID NOT NULL,
    "commentId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommentV2Like_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "Follow" (
    "_id" UUID NOT NULL,
    "followerId" UUID NOT NULL,
    "followingId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Follow_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "Collection" (
    "_id" UUID NOT NULL,
    "ownerId" UUID NOT NULL,
    "title" TEXT,
    "description" TEXT,
    "status" "CollectionStatus" NOT NULL DEFAULT 'DRAFT',
    "visibility" "CollectionVisibility" NOT NULL DEFAULT 'PUBLIC',
    "type" "CollectionType" NOT NULL DEFAULT 'EVERYBODY',
    "categoryId" UUID,
    "minPrice" DOUBLE PRECISION,
    "maxPrice" DOUBLE PRECISION,
    "isAvailableInStore" BOOLEAN NOT NULL DEFAULT false,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "likesCount" INTEGER NOT NULL DEFAULT 0,
    "dislikesCount" INTEGER NOT NULL DEFAULT 0,
    "commentsCount" INTEGER NOT NULL DEFAULT 0,
    "patchesCount" INTEGER NOT NULL DEFAULT 0,
    "viewsCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "Collection_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "CollectionCategory" (
    "_id" UUID NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CollectionCategory_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "CollectionAccess" (
    "_id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "viewerId" UUID NOT NULL,
    "state" "AccessState" NOT NULL DEFAULT 'PENDING',
    "grantedBy" UUID,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CollectionAccess_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "CollectionMedia" (
    "_id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "fileUploadId" UUID NOT NULL,
    "orderIndex" INTEGER NOT NULL DEFAULT 0,
    "mediaType" "FileType" NOT NULL,
    "likesCount" INTEGER NOT NULL DEFAULT 0,
    "commentsCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "CollectionMedia_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "CollectionReaction" (
    "_id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "type" "ReactionType" NOT NULL,
    "clientEventId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CollectionReaction_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "CollectionComment" (
    "_id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CollectionComment_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "CommentReaction" (
    "_id" UUID NOT NULL,
    "commentId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "type" "ReactionType" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommentReaction_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "Patch" (
    "_id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "patchingBrandId" UUID NOT NULL,
    "weight" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Patch_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "View" (
    "_id" UUID NOT NULL,
    "collectionId" UUID NOT NULL,
    "viewerId" UUID,
    "ipHash" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "View_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "Notification" (
    "_id" UUID NOT NULL,
    "recipientId" UUID NOT NULL,
    "actorId" UUID,
    "type" "NotificationType" NOT NULL,
    "payload" JSONB,
    "html" TEXT,
    "isRead" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "PresignedUpload" (
    "_id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "originalName" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "fileType" "FileType" NOT NULL,
    "s3Key" TEXT NOT NULL,
    "size" INTEGER,
    "status" "PresignStatus" NOT NULL DEFAULT 'PENDING',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PresignedUpload_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "DailyLikeAggregate" (
    "id" TEXT NOT NULL,
    "contentId" TEXT NOT NULL,
    "contentType" "ContentTarget" NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "DailyLikeAggregate_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "QuarantinedLike" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "contentId" TEXT NOT NULL,
    "contentType" "ContentTarget" NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "QuarantinedLike_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CollectionMediaReaction" (
    "_id" UUID NOT NULL,
    "collectionMediaId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "type" "ReactionType" NOT NULL,
    "clientEventId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CollectionMediaReaction_pkey" PRIMARY KEY ("_id")
);

CREATE TABLE "_PostImages" (
    "A" UUID NOT NULL,
    "B" UUID NOT NULL,

    CONSTRAINT "_PostImages_AB_pkey" PRIMARY KEY ("A","B")
);

CREATE UNIQUE INDEX "User_username_key" ON "User"("username");

CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

CREATE UNIQUE INDEX "User_cacNumber_key" ON "User"("cacNumber");

CREATE UNIQUE INDEX "User_tin_key" ON "User"("tin");

CREATE UNIQUE INDEX "User_ceoNin_key" ON "User"("ceoNin");

CREATE UNIQUE INDEX "User_industriNumber_key" ON "User"("industriNumber");

CREATE UNIQUE INDEX "User_emailVerificationCode_key" ON "User"("emailVerificationCode");

CREATE UNIQUE INDEX "FileUpload_s3Key_key" ON "FileUpload"("s3Key");

CREATE UNIQUE INDEX "RefreshToken_tokenHash_key" ON "RefreshToken"("tokenHash");

CREATE INDEX "RefreshToken_userId_createdAt_idx" ON "RefreshToken"("userId", "createdAt");

CREATE UNIQUE INDEX "Like_clientEventId_key" ON "Like"("clientEventId");

CREATE UNIQUE INDEX "Like_postId_userId_key" ON "Like"("postId", "userId");

CREATE INDEX "CommentV2_targetType_targetId_createdAt_idx" ON "CommentV2"("targetType", "targetId", "createdAt");

CREATE INDEX "CommentV2_parentId_createdAt_idx" ON "CommentV2"("parentId", "createdAt");

CREATE INDEX "CommentV2Like_userId_createdAt_idx" ON "CommentV2Like"("userId", "createdAt");

CREATE UNIQUE INDEX "CommentV2Like_commentId_userId_key" ON "CommentV2Like"("commentId", "userId");

CREATE INDEX "Follow_followingId_idx" ON "Follow"("followingId");

CREATE INDEX "Follow_followerId_idx" ON "Follow"("followerId");

CREATE UNIQUE INDEX "Follow_followerId_followingId_key" ON "Follow"("followerId", "followingId");

CREATE INDEX "Collection_status_createdAt_idx" ON "Collection"("status", "createdAt");

CREATE INDEX "Collection_status_patchesCount_idx" ON "Collection"("status", "patchesCount");

CREATE INDEX "Collection_status_visibility_createdAt_idx" ON "Collection"("status", "visibility", "createdAt");

CREATE UNIQUE INDEX "CollectionCategory_slug_key" ON "CollectionCategory"("slug");

CREATE INDEX "CollectionCategory_isActive_order_idx" ON "CollectionCategory"("isActive", "order");

CREATE INDEX "CollectionAccess_collectionId_state_idx" ON "CollectionAccess"("collectionId", "state");

CREATE INDEX "CollectionAccess_viewerId_state_idx" ON "CollectionAccess"("viewerId", "state");

CREATE UNIQUE INDEX "CollectionAccess_collectionId_viewerId_key" ON "CollectionAccess"("collectionId", "viewerId");

CREATE INDEX "CollectionReaction_collectionId_idx" ON "CollectionReaction"("collectionId");

CREATE UNIQUE INDEX "CollectionReaction_collectionId_userId_key" ON "CollectionReaction"("collectionId", "userId");

CREATE UNIQUE INDEX "CommentReaction_commentId_userId_key" ON "CommentReaction"("commentId", "userId");

CREATE INDEX "View_collectionId_idx" ON "View"("collectionId");

CREATE INDEX "Notification_recipientId_idx" ON "Notification"("recipientId");

CREATE INDEX "Notification_recipientId_isRead_idx" ON "Notification"("recipientId", "isRead");

CREATE INDEX "Notification_recipientId_createdAt_idx" ON "Notification"("recipientId", "createdAt");

CREATE UNIQUE INDEX "PresignedUpload_s3Key_key" ON "PresignedUpload"("s3Key");

CREATE INDEX "DailyLikeAggregate_contentType_contentId_idx" ON "DailyLikeAggregate"("contentType", "contentId");

CREATE UNIQUE INDEX "DailyLikeAggregate_contentType_contentId_date_key" ON "DailyLikeAggregate"("contentType", "contentId", "date");

CREATE INDEX "QuarantinedLike_userId_contentType_contentId_idx" ON "QuarantinedLike"("userId", "contentType", "contentId");

CREATE INDEX "CollectionMediaReaction_collectionMediaId_idx" ON "CollectionMediaReaction"("collectionMediaId");

CREATE UNIQUE INDEX "CollectionMediaReaction_collectionMediaId_userId_key" ON "CollectionMediaReaction"("collectionMediaId", "userId");

CREATE INDEX "_PostImages_B_index" ON "_PostImages"("B");

ALTER TABLE "User" ADD CONSTRAINT "User_profileImageId_fkey" FOREIGN KEY ("profileImageId") REFERENCES "FileUpload"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "User" ADD CONSTRAINT "User_bannerImageId_fkey" FOREIGN KEY ("bannerImageId") REFERENCES "FileUpload"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "FileUpload" ADD CONSTRAINT "FileUpload_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Post" ADD CONSTRAINT "Post_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Post" ADD CONSTRAINT "Post_videoId_fkey" FOREIGN KEY ("videoId") REFERENCES "FileUpload"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Comment" ADD CONSTRAINT "Comment_postId_fkey" FOREIGN KEY ("postId") REFERENCES "Post"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Comment" ADD CONSTRAINT "Comment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "RefreshToken" ADD CONSTRAINT "RefreshToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Like" ADD CONSTRAINT "Like_postId_fkey" FOREIGN KEY ("postId") REFERENCES "Post"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Like" ADD CONSTRAINT "Like_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CommentV2" ADD CONSTRAINT "CommentV2_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CommentV2" ADD CONSTRAINT "CommentV2_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "CommentV2"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CommentV2Like" ADD CONSTRAINT "CommentV2Like_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "CommentV2"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CommentV2Like" ADD CONSTRAINT "CommentV2Like_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Follow" ADD CONSTRAINT "Follow_followerId_fkey" FOREIGN KEY ("followerId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Follow" ADD CONSTRAINT "Follow_followingId_fkey" FOREIGN KEY ("followingId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Collection" ADD CONSTRAINT "Collection_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Collection" ADD CONSTRAINT "Collection_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "CollectionCategory"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CollectionAccess" ADD CONSTRAINT "CollectionAccess_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionAccess" ADD CONSTRAINT "CollectionAccess_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionMedia" ADD CONSTRAINT "CollectionMedia_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionMedia" ADD CONSTRAINT "CollectionMedia_fileUploadId_fkey" FOREIGN KEY ("fileUploadId") REFERENCES "FileUpload"("_id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CollectionReaction" ADD CONSTRAINT "CollectionReaction_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionReaction" ADD CONSTRAINT "CollectionReaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionComment" ADD CONSTRAINT "CollectionComment_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionComment" ADD CONSTRAINT "CollectionComment_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CommentReaction" ADD CONSTRAINT "CommentReaction_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "CollectionComment"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CommentReaction" ADD CONSTRAINT "CommentReaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Patch" ADD CONSTRAINT "Patch_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Patch" ADD CONSTRAINT "Patch_patchingBrandId_fkey" FOREIGN KEY ("patchingBrandId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "View" ADD CONSTRAINT "View_collectionId_fkey" FOREIGN KEY ("collectionId") REFERENCES "Collection"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "View" ADD CONSTRAINT "View_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "User"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Notification" ADD CONSTRAINT "Notification_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Notification" ADD CONSTRAINT "Notification_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("_id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PresignedUpload" ADD CONSTRAINT "PresignedUpload_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionMediaReaction" ADD CONSTRAINT "CollectionMediaReaction_collectionMediaId_fkey" FOREIGN KEY ("collectionMediaId") REFERENCES "CollectionMedia"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CollectionMediaReaction" ADD CONSTRAINT "CollectionMediaReaction_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "_PostImages" ADD CONSTRAINT "_PostImages_A_fkey" FOREIGN KEY ("A") REFERENCES "FileUpload"("_id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "_PostImages" ADD CONSTRAINT "_PostImages_B_fkey" FOREIGN KEY ("B") REFERENCES "Post"("_id") ON DELETE CASCADE ON UPDATE CASCADE;
