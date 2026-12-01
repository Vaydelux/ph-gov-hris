import { Controller, Get, HttpCode, Inject, NotFoundException, Param, Post } from "@nestjs/common";
import { CurrentUser, type AuthUser } from "./auth";
import { PrismaService } from "./platform";

@Controller("notifications")
export class NotificationsController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Get()
  async list(@CurrentUser() user: AuthUser) {
    const rows = await this.prisma.notification.findMany({
      where: { userId: user.sub }, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 40,
      select: { id: true, type: true, title: true, body: true, read: true, createdAt: true, link: true },
    });
    return rows.map(row => ({ ...row, createdAt: row.createdAt.toISOString(),
      link: row.link && /^\/(?!\/)[a-zA-Z0-9/_-]*(?:\?[a-zA-Z0-9=&_-]*)?$/.test(row.link) ? row.link : undefined }));
  }

  @Get("unread-count")
  unread(@CurrentUser() user: AuthUser) {
    return this.prisma.notification.count({ where: { userId: user.sub, read: false } });
  }

  @Post("read-all")
  @HttpCode(204)
  async all(@CurrentUser() user: AuthUser) {
    await this.prisma.notification.updateMany({ where: { userId: user.sub, read: false }, data: { read: true } });
  }

  @Post(":id/read")
  @HttpCode(204)
  async read(@Param("id") id: string, @CurrentUser() user: AuthUser) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      throw new NotFoundException({ code: "NOT_FOUND", message: "Notification not found." });
    const result = await this.prisma.notification.updateMany({ where: { id, userId: user.sub }, data: { read: true } });
    if (!result.count) throw new NotFoundException({ code: "NOT_FOUND", message: "Notification not found." });
  }
}
