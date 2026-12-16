using System.Security.Claims;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.Cookies;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using Npgsql;
using System.Security.Cryptography;
using System.Text;
using System.Threading.RateLimiting;

if (args is ["--healthcheck"])
{
    using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
    try
    {
        using var reply = await client.GetAsync("http://127.0.0.1:8080/api/health");
        Environment.ExitCode = reply.IsSuccessStatusCode ? 0 : 1;
    }
    catch (HttpRequestException) { Environment.ExitCode = 1; }
    catch (TaskCanceledException) { Environment.ExitCode = 1; }
    return;
}

var builder = WebApplication.CreateBuilder(args);
var connection = builder.Configuration.GetConnectionString("Lab")
    ?? "Host=127.0.0.1;Port=5444;Database=labbron;Username=labbron;Password=labbron-local";
builder.Services.AddDbContext<LabDb>(options => options.UseNpgsql(connection));
builder.Services.AddScoped<IPasswordHasher<Person>, PasswordHasher<Person>>();
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.AddPolicy("login", context => RateLimitPartition.GetFixedWindowLimiter(
        context.Connection.RemoteIpAddress?.ToString() ?? "local",
        _ => new FixedWindowRateLimiterOptions { PermitLimit = 12, Window = TimeSpan.FromMinutes(1) }));
    options.AddPolicy("register", context => RateLimitPartition.GetFixedWindowLimiter(
        context.Connection.RemoteIpAddress?.ToString() ?? "local",
        _ => new FixedWindowRateLimiterOptions { PermitLimit = 6, Window = TimeSpan.FromMinutes(1) }));
});
builder.Services.AddAuthentication(CookieAuthenticationDefaults.AuthenticationScheme).AddCookie(options =>
{
    options.Cookie.Name = "LabBron.Session";
    options.Cookie.SameSite = SameSiteMode.Strict;
    options.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
    options.Events.OnRedirectToLogin = ctx => { ctx.Response.StatusCode = 401; return Task.CompletedTask; };
    options.Events.OnRedirectToAccessDenied = ctx => { ctx.Response.StatusCode = 403; return Task.CompletedTask; };
    options.Events.OnValidatePrincipal = async ctx =>
    {
        var db = ctx.HttpContext.RequestServices.GetRequiredService<LabDb>();
        var principal = ctx.Principal;
        var account = principal is null ? null : await db.People.FindAsync(LabAccount.Id(principal));
        if (principal is null || account is null || !LabAccount.CanSignIn(account) || account.Role != principal.FindFirstValue(ClaimTypes.Role)
            || account.Name != principal.Identity?.Name
            || LabAccount.Stamp(account) != principal.FindFirstValue("account_stamp"))
        {
            ctx.RejectPrincipal();
            await ctx.HttpContext.SignOutAsync();
        }
    };
});
builder.Services.AddAuthorization();

var app = builder.Build();
using (var scope = app.Services.CreateScope())
{
    await scope.ServiceProvider.GetRequiredService<LabDb>().Initialize(app.Configuration);
}

app.UseDefaultFiles();
app.UseStaticFiles();
app.Use(async (context, next) =>
{
    if (context.Request.Path.StartsWithSegments("/api")
        && HttpMethods.IsPost(context.Request.Method)
        && context.Request.Headers["X-LabBron"] != "1")
    {
        context.Response.StatusCode = 403;
        return;
    }
    await next();
});
app.UseAuthentication();
app.UseAuthorization();
app.UseRateLimiter();

app.MapGet("/api/health", async (LabDb db) =>
    await db.Database.CanConnectAsync() ? Results.Ok(new { status = "ok" }) : Results.StatusCode(503));
app.MapPost("/api/session", async (Login input, LabDb db, HttpContext context, IPasswordHasher<Person> hasher) =>
{
    var email = input.Email?.Trim().ToLowerInvariant();
    if (string.IsNullOrEmpty(email) || string.IsNullOrEmpty(input.Password) || input.Password.Length > 128)
        return Results.Unauthorized();
    var user = await db.People.SingleOrDefaultAsync(person => person.Email == email);
    if (user?.PasswordHash is null
        || hasher.VerifyHashedPassword(user, user.PasswordHash, input.Password) == PasswordVerificationResult.Failed)
        return Results.Unauthorized();
    if (!LabAccount.CanSignIn(user)) return Results.Unauthorized();
    await LabAccount.SignIn(context, user);
    return Results.Ok(new { user.Id, user.Name, user.Role, user.Email });
}).RequireRateLimiting("login");
app.MapPost("/api/register", Operations.RegisterStudent).RequireRateLimiting("register");
app.MapGet("/api/registration/groups", async (LabDb db) =>
    Results.Ok(await db.Groups.Where(group => StudyGroup.RegistrationNames.Contains(group.Name))
        .OrderBy(group => group.Name).ToListAsync()));
app.MapPost("/api/logout", async (HttpContext context) =>
{
    await context.SignOutAsync();
    return Results.NoContent();
});

var api = app.MapGroup("/api").RequireAuthorization();
api.MapOperations();
api.MapGet("/dashboard", async (LabDb db, ClaimsPrincipal user) =>
{
    var id = LabAccount.Id(user);
    var role = user.FindFirstValue(ClaimTypes.Role)!;
    var status = await db.People.Where(person => person.Id == id).Select(person => person.Status).SingleAsync();
    var now = DateTimeOffset.UtcNow;
    var items = await db.Equipment.AsNoTracking().OrderBy(item => item.Id)
        .Select(item => new { item.Id, item.Name, item.Code, item.Condition, item.Description,
            category = item.Category.Name, room = item.Lab.Room,
            nextBooking = db.Bookings.Where(booking => booking.EquipmentId == item.Id
                    && (booking.Status == "booked" || booking.Status == "issued") && booking.EndsAt > now)
                .OrderBy(booking => booking.StartsAt)
                .Select(booking => new { booking.StartsAt, booking.EndsAt }).FirstOrDefault(),
            reservedNow = db.Bookings.Any(booking => booking.EquipmentId == item.Id
                && (booking.Status == "issued" || booking.Status == "booked"
                    && booking.StartsAt <= now && booking.EndsAt > now)) }).ToListAsync();
    var bookings = await db.Bookings.AsNoTracking()
        .Where(booking => role == "staff" || role == "admin" || booking.StudentId == id)
        .OrderByDescending(booking => booking.StartsAt)
        .Select(booking => new { booking.Id, booking.EquipmentId, equipment = booking.Equipment.Name,
            student = booking.Student.Name, studentStatus = booking.Student.Status,
            booking.StartsAt, booking.EndsAt, booking.Status, booking.Purpose })
        .ToListAsync();
    var unread = await db.Notifications.CountAsync(n => n.PersonId == id && n.ReadAt == null);
    return Results.Ok(new { user = new { id, name = user.Identity!.Name, role, status }, items, bookings, unread,
        earliestBooking = BookingCalendar.EarliestStart(now), latestBooking = BookingCalendar.LatestEnd(now) });
});
api.MapGet("/equipment/{id:int}/availability", async (int id, LabDb db) =>
{
    if (!await db.Equipment.AnyAsync(item => item.Id == id)) return Results.NotFound();
    var now = DateTimeOffset.UtcNow;
    return Results.Ok(await db.Bookings.AsNoTracking()
        .Where(b => b.EquipmentId == id && (b.Status == "issued" || b.Status == "booked" && b.EndsAt > now))
        .OrderBy(b => b.StartsAt).Select(b => new { b.StartsAt, b.EndsAt, b.Status }).ToListAsync());
});
api.MapPost("/bookings", async (BookingRequest input, LabDb db, ClaimsPrincipal user) =>
{
    if (!user.IsInRole("student")) return Results.Forbid();
    var start = input.StartsAt.ToUniversalTime();
    var end = input.EndsAt.ToUniversalTime();
    var windowError = BookingCalendar.Validate(start, end, DateTimeOffset.UtcNow);
    if (windowError is not null) return Error(400, windowError);
    var purpose = input.Purpose?.Trim() ?? "";
    if (purpose.Length > 250) return Error(400, "Цель бронирования должна быть не длиннее 250 символов.");
    await using var tx = await db.Database.BeginTransactionAsync();
    var studentId = LabAccount.Id(user);
    await db.LockPerson(studentId);
    if (!await db.People.AnyAsync(person => person.Id == studentId && person.Role == "student"
        && (person.Status == "active" || person.Status == "pending")))
        return Results.Forbid();
    await db.LockEquipment(input.EquipmentId);
    var item = await db.Equipment.FindAsync(input.EquipmentId);
    if (item is null) return Results.NotFound();
    if (item.Condition != "ready") return Error(409, "Прибор недоступен для бронирования.");
    var booking = new Reservation { EquipmentId = item.Id, StudentId = studentId,
        StartsAt = start, EndsAt = end, Purpose = purpose, Status = "booked" };
    db.Bookings.Add(booking);
    Operations.Notify(db, booking.StudentId, $"Подтверждена бронь: {item.Name}.");
    try
    {
        await db.SaveChangesAsync();
        await tx.CommitAsync();
        return Results.Created($"/api/bookings/{booking.Id}", new { booking.Id });
    }
    catch (DbUpdateException error) when (error.InnerException is PostgresException { SqlState: "23P01" })
    {
        return Error(409, "Прибор уже забронирован на это время. Выберите другой интервал.");
    }
});
api.MapPost("/bookings/{id:int}/{action}", async (int id, string action, ActionRequest input,
    LabDb db, ClaimsPrincipal user) =>
{
    var staff = user.IsInRole("staff");
    var admin = user.IsInRole("admin");
    if (action is not ("cancel" or "issue" or "return")) return Results.NotFound();
    if (action != "cancel" && !staff) return Results.Forbid();
    var person = LabAccount.Id(user);
    await using var tx = await db.Database.BeginTransactionAsync();
    var equipmentId = await db.Bookings.Where(b => b.Id == id).Select(b => b.EquipmentId).SingleOrDefaultAsync();
    if (equipmentId == 0) return Results.NotFound();
    await db.LockEquipment(equipmentId);
    var booking = await db.Bookings.Include(b => b.Equipment).SingleAsync(b => b.Id == id);
    if (!staff && !admin && booking.StudentId != person) return Results.NotFound();
    var now = DateTimeOffset.UtcNow;
    var notes = input.Notes?.Trim() ?? "";
    if (notes.Length > 500) return Error(400, "Комментарий должен быть не длиннее 500 символов.");

    switch (action)
    {
        case "cancel" when booking.Status == "booked":
            if (admin && notes.Length == 0) return Error(400, "Укажите причину отмены брони.");
            booking.Status = "cancelled";
            break;
        case "issue" when booking.Status == "booked":
            if (!await db.People.AnyAsync(person => person.Id == booking.StudentId && person.Status == "active"))
                return Error(409, "Выдать прибор можно после подтверждения учётной записи студента.");
            if (booking.Equipment.Condition != "ready" || booking.EndsAt <= now)
                return Error(409, "Прибор недоступен или время брони уже закончилось.");
            if (await db.Bookings.AnyAsync(b => b.EquipmentId == equipmentId && b.Status == "issued"))
                return Error(409, "Сначала оформите возврат предыдущей выдачи.");
            db.Issues.Add(new Issue { ReservationId = id, StaffId = person, IssuedAt = now });
            booking.Status = "issued";
            break;
        case "return" when booking.Status == "issued":
            var issue = await db.Issues.SingleAsync(x => x.ReservationId == id);
            var report = new ReturnReport { IssueId = issue.Id, StaffId = person, ReturnedAt = now,
                Damaged = input.Damaged, Notes = notes };
            db.Returns.Add(report);
            booking.Status = "returned";
            if (input.Damaged)
            {
                booking.Equipment.Condition = "service";
                db.Repairs.Add(new Repair { EquipmentId = equipmentId, ReturnReport = report,
                    CreatedAt = now, Details = notes });
                var affected = await db.Bookings.Where(b => b.EquipmentId == equipmentId
                    && b.Status == "booked").ToListAsync();
                foreach (var reservation in affected)
                {
                    reservation.Status = "cancelled";
                    db.Events.Add(new ReservationEvent { ReservationId = reservation.Id, PersonId = person,
                        Status = "cancelled", At = now });
                    Operations.Notify(db, reservation.StudentId,
                        $"Бронь отменена: {booking.Equipment.Name} отправлен на обслуживание.");
                }
            }
            break;
        default:
            return Error(409, "Это действие недоступно для текущего статуса брони.");
    }

    db.Events.Add(new ReservationEvent { ReservationId = id, PersonId = person, Status = booking.Status, At = now });
    var message = action switch
    {
        "issue" => "Прибор выдан",
        "return" => "Возврат оформлен",
        _ => "Бронь отменена",
    };
    var detail = admin && action == "cancel" ? $" Причина: {notes}" : "";
    Operations.Notify(db, booking.StudentId, $"{message}: {booking.Equipment.Name}.{detail}");
    await db.SaveChangesAsync();
    await tx.CommitAsync();
    return Results.Ok(new { booking.Id, booking.Status });
});

app.MapFallbackToFile("index.html");
app.Run();

static IResult Error(int status, string message) => Results.Json(new { message }, statusCode: status);
record Login(string? Email, string? Password);
record BookingRequest(int EquipmentId, DateTimeOffset StartsAt, DateTimeOffset EndsAt, string? Purpose);
record ActionRequest(bool Damaged = false, string? Notes = null);

static class BookingCalendar
{
    static readonly TimeZoneInfo Moscow = TimeZoneInfo.FindSystemTimeZoneById("Europe/Moscow");
    public static DateTimeOffset EarliestStart(DateTimeOffset now) => Boundary(now, 1);
    public static DateTimeOffset LatestEnd(DateTimeOffset now) => Boundary(now, 8);

    static DateTimeOffset Boundary(DateTimeOffset now, int days)
    {
        var local = TimeZoneInfo.ConvertTime(now, Moscow).Date.AddDays(days);
        return new DateTimeOffset(local, Moscow.GetUtcOffset(local)).ToUniversalTime();
    }

    public static string? Validate(DateTimeOffset start, DateTimeOffset end, DateTimeOffset now)
    {
        if (end <= start) return "Конец брони должен быть позже начала.";
        if (start < EarliestStart(now) || end > LatestEnd(now))
            return "Бронь должна помещаться в семь дней начиная с завтрашнего по МСК.";
        return null;
    }
}

static class LabAccount
{
    public static bool CanSignIn(Person account) =>
        account.Status == "active" || (account.Status == "pending" && account.Role == "student");

    public static int Id(ClaimsPrincipal user) =>
        int.TryParse(user.FindFirstValue(ClaimTypes.NameIdentifier), out var id) ? id : 0;

    public static string Stamp(Person account) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(account.PasswordHash ?? "")));

    public static Task SignIn(HttpContext context, Person account)
    {
        var claims = new[] {
            new Claim(ClaimTypes.NameIdentifier, account.Id.ToString()),
            new Claim(ClaimTypes.Name, account.Name),
            new Claim(ClaimTypes.Role, account.Role),
            new Claim("account_stamp", Stamp(account)),
        };
        var identity = new ClaimsIdentity(claims, CookieAuthenticationDefaults.AuthenticationScheme);
        return context.SignInAsync(new ClaimsPrincipal(identity));
    }
}

