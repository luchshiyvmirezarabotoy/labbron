using System.Net.Mail;
using System.Security.Claims;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;
using Npgsql;

static class Operations
{
    public static void MapOperations(this RouteGroupBuilder api)
    {
        api.MapPost("/account/password", ChangePassword);
        api.MapGet("/notifications", ListNotifications);
        api.MapPost("/notifications/read", MarkNotifications);
        api.MapGet("/repairs", ListRepairs).RequireAuthorization(policy => policy.RequireRole("staff", "admin"));
        api.MapPost("/repairs/open", OpenRepair).RequireAuthorization(policy => policy.RequireRole("staff", "admin"));
        api.MapPost("/repairs/{id:int}/resolve", ResolveRepair).RequireAuthorization(policy => policy.RequireRole("staff", "admin"));

        var admin = api.MapGroup("/admin").RequireAuthorization(policy => policy.RequireRole("admin"));
        admin.MapGet("/directory", async (LabDb db) => Results.Ok(new
        {
            people = await db.People.Where(x => x.Status != "removed")
                .OrderBy(x => x.Status == "pending" ? 0 : 1).ThenBy(x => x.Name)
                .Select(x => new { x.Id, x.Email, x.Name, x.Role, x.StudyGroupId, x.StudentCard, x.Status }).ToListAsync(),
            groups = await db.Groups.OrderBy(x => x.Name).ToListAsync(),
            labs = await db.Labs.OrderBy(x => x.Name).ToListAsync(),
            categories = await db.Categories.OrderBy(x => x.Name).ToListAsync(),
            equipment = await db.Equipment.OrderBy(x => x.Name)
                .Select(x => new { x.Id, x.Name, x.Code, x.Description, x.LabId, x.CategoryId }).ToListAsync(),
        }));
        admin.MapPost("/people", SavePerson);
        admin.MapPost("/people/{id:int}/approve", ApproveStudent);
        admin.MapPost("/people/{id:int}/remove", RemovePerson);
        admin.MapPost("/equipment", SaveEquipment);
    }

    public static async Task<IResult> RegisterStudent(StudentRegistration input, LabDb db, IPasswordHasher<Person> hasher,
        HttpContext context)
    {
        var name = input.Name?.Trim() ?? "";
        var email = input.Email?.Trim().ToLowerInvariant() ?? "";
        var studentCard = input.StudentCard?.Trim() ?? "";
        if (name.Length is < 2 or > 100 || !ValidEmail(email))
            return Error(400, "Проверьте ФИО и адрес электронной почты.");
        if (studentCard.Length != 6 || studentCard.Any(character => !char.IsAsciiDigit(character)))
            return Error(400, "Номер студенческого билета должен состоять из шести цифр.");
        if (!await db.Groups.AnyAsync(group => group.Id == input.StudyGroupId
            && StudyGroup.RegistrationNames.Contains(group.Name)))
            return Error(400, "Выберите учебную группу из списка.");
        if (!PasswordValid(input.Password))
            return Error(400, "Пароль должен содержать от 10 до 128 символов.");
        var person = new Person { Name = name, Email = email, Role = "student",
            StudentCard = studentCard, Status = "pending", StudyGroupId = input.StudyGroupId };
        person.PasswordHash = hasher.HashPassword(person, input.Password!);
        db.People.Add(person);
        var administrators = await db.People.Where(x => x.Role == "admin" && x.Status == "active")
            .Select(x => x.Id).ToListAsync();
        foreach (var id in administrators) Notify(db, id, $"Новая заявка на регистрацию: {name}.");
        try { await db.SaveChangesAsync(); }
        catch (DbUpdateException e) when (IsDuplicate(e))
        {
            return Error(409, "Этот адрес или номер студенческого билета уже используется.");
        }
        await LabAccount.SignIn(context, person);
        return Results.Json(new { status = person.Status }, statusCode: 201);
    }

    static async Task<IResult> ApproveStudent(int id, LabDb db)
    {
        var updated = await db.People.Where(person => person.Id == id && person.Role == "student"
            && person.Status == "pending" && person.StudentCard != null)
            .ExecuteUpdateAsync(setters => setters.SetProperty(person => person.Status, "active"));
        return updated == 1 ? Results.NoContent() : Error(409, "Эта заявка уже обработана или отсутствует.");
    }

    static async Task<IResult> RemovePerson(int id, LabDb db, ClaimsPrincipal administrator)
    {
        var administratorId = LabAccount.Id(administrator);
        if (id == administratorId) return Error(409, "Нельзя аннулировать собственный аккаунт.");
        await using var tx = await db.Database.BeginTransactionAsync();
        await db.LockPerson(Math.Min(id, administratorId));
        await db.LockPerson(Math.Max(id, administratorId));
        if (!await db.People.AnyAsync(person => person.Id == administratorId
            && person.Status == "active" && person.Role == "admin")) return Results.Forbid();
        var person = await db.People.FindAsync(id);
        if (person is null || person.Status == "removed") return Results.NotFound();
        var equipmentIds = await db.Bookings.Where(booking => booking.StudentId == id && booking.Status == "booked")
            .Select(booking => booking.EquipmentId).Distinct().OrderBy(equipmentId => equipmentId).ToListAsync();
        foreach (var equipmentId in equipmentIds) await db.LockEquipment(equipmentId);
        var bookings = await db.Bookings.Where(booking => booking.StudentId == id && booking.Status == "booked").ToListAsync();
        var now = DateTimeOffset.UtcNow;
        foreach (var booking in bookings)
        {
            booking.Status = "cancelled";
            db.Events.Add(new ReservationEvent { ReservationId = booking.Id, PersonId = administratorId,
                Status = "cancelled", At = now });
        }
        person.Status = "removed";
        person.Email = null;
        person.StudentCard = null;
        person.PasswordHash = null;
        await db.SaveChangesAsync();
        await tx.CommitAsync();
        return Results.NoContent();
    }

    public static void Notify(LabDb db, int person, string message) =>
        db.Notifications.Add(new Notification { PersonId = person, Message = message, CreatedAt = DateTimeOffset.UtcNow });

    static async Task<IResult> ChangePassword(PasswordChange input, LabDb db, ClaimsPrincipal user,
        IPasswordHasher<Person> hasher, HttpContext context)
    {
        if (!PasswordValid(input.NewPassword)) return Error(400, "Новый пароль должен содержать от 10 до 128 символов.");
        var person = await db.People.FindAsync(LabAccount.Id(user));
        if (person?.PasswordHash is null || string.IsNullOrEmpty(input.CurrentPassword) || input.CurrentPassword.Length > 128 ||
            hasher.VerifyHashedPassword(person, person.PasswordHash, input.CurrentPassword) == PasswordVerificationResult.Failed)
            return Error(400, "Текущий пароль указан неверно.");
        person.PasswordHash = hasher.HashPassword(person, input.NewPassword!);
        await db.SaveChangesAsync();
        await LabAccount.SignIn(context, person);
        return Results.NoContent();
    }

    static async Task<IResult> ListNotifications(LabDb db, ClaimsPrincipal user)
    {
        var id = LabAccount.Id(user);
        return Results.Ok(await db.Notifications.Where(n => n.PersonId == id)
            .OrderByDescending(n => n.CreatedAt).ThenByDescending(n => n.Id).Take(100)
            .Select(n => new { n.Id, n.Message, n.CreatedAt, n.ReadAt }).ToListAsync());
    }

    static async Task<IResult> MarkNotifications(LabDb db, ClaimsPrincipal user)
    {
        var id = LabAccount.Id(user);
        var now = DateTimeOffset.UtcNow;
        await db.Notifications.Where(n => n.PersonId == id && n.ReadAt == null)
            .ExecuteUpdateAsync(setters => setters.SetProperty(n => n.ReadAt, now));
        return Results.NoContent();
    }

    static async Task<IResult> ListRepairs(LabDb db) => Results.Ok(await db.Repairs.AsNoTracking()
        .OrderBy(x => x.ResolvedAt != null).ThenByDescending(x => x.CreatedAt)
        .Select(x => new { x.Id, x.EquipmentId, equipment = x.Equipment.Name,
            x.CreatedAt, x.Details, x.ResolvedAt, x.Resolution }).ToListAsync());

    static async Task<IResult> OpenRepair(RepairOpen input, LabDb db, ClaimsPrincipal user)
    {
        var details = input.Details?.Trim() ?? "";
        if (details.Length is < 1 or > 500) return Error(400, "Опишите неисправность (до 500 символов).");
        await using var tx = await db.Database.BeginTransactionAsync();
        await db.LockEquipment(input.EquipmentId);
        var item = await db.Equipment.FindAsync(input.EquipmentId);
        if (item is null) return Results.NotFound();
        if (await db.Repairs.AnyAsync(r => r.EquipmentId == item.Id && r.ResolvedAt == null))
            return Error(409, "У прибора уже есть открытый ремонт.");
        if (await db.Bookings.AnyAsync(b => b.EquipmentId == item.Id && b.Status == "issued"))
            return Error(409, "Сначала оформите возврат выданного прибора.");
        var now = DateTimeOffset.UtcNow;
        item.Condition = "service";
        var repair = new Repair { EquipmentId = item.Id, CreatedAt = now, Details = details };
        db.Repairs.Add(repair);
        var affected = await db.Bookings.Where(b => b.EquipmentId == item.Id && b.Status == "booked").ToListAsync();
        foreach (var reservation in affected)
        {
            reservation.Status = "cancelled";
            db.Events.Add(new ReservationEvent { ReservationId = reservation.Id, PersonId = LabAccount.Id(user),
                Status = "cancelled", At = now });
            Notify(db, reservation.StudentId, $"Бронь отменена: {item.Name} отправлен на обслуживание.");
        }
        await db.SaveChangesAsync();
        await tx.CommitAsync();
        return Results.Ok(new { repair.Id });
    }

    static async Task<IResult> ResolveRepair(int id, RepairResolve input, LabDb db, ClaimsPrincipal user)
    {
        var note = input.Resolution?.Trim() ?? "";
        if (note.Length is < 1 or > 500) return Error(400, "Укажите, что было сделано (до 500 символов).");
        await using var tx = await db.Database.BeginTransactionAsync();
        var equipmentId = await db.Repairs.Where(r => r.Id == id).Select(r => r.EquipmentId).SingleOrDefaultAsync();
        if (equipmentId == 0) return Results.NotFound();
        await db.LockEquipment(equipmentId);
        var repair = await db.Repairs.Include(r => r.Equipment).SingleAsync(r => r.Id == id);
        if (repair.ResolvedAt is not null) return Error(409, "Эта заявка уже закрыта.");
        repair.ResolvedAt = DateTimeOffset.UtcNow;
        repair.ResolvedById = LabAccount.Id(user);
        repair.Resolution = note;
        repair.Equipment.Condition = "ready";
        await db.SaveChangesAsync();
        await tx.CommitAsync();
        return Results.Ok(new { repair.Id });
    }

    static async Task<IResult> SavePerson(PersonForm input, LabDb db, IPasswordHasher<Person> hasher)
    {
        var name = input.Name?.Trim() ?? "";
        var email = input.Email?.Trim().ToLowerInvariant() ?? "";
        if (name.Length is < 2 or > 100 || !ValidEmail(email) || input.Role is not ("student" or "staff"))
            return Error(400, "Проверьте имя, почту и роль пользователя.");
        if ((input.Id is null || !string.IsNullOrEmpty(input.Password)) && !PasswordValid(input.Password))
            return Error(400, "Пароль должен содержать от 10 до 128 символов.");
        if (input.Role == "student" && input.StudyGroupId is int groupId && !await db.Groups.AnyAsync(g => g.Id == groupId))
            return Error(400, "Выберите существующую учебную группу.");

        var person = input.Id is int id ? await db.People.FindAsync(id) : new Person();
        if (person is null || person.Status == "removed") return Results.NotFound();
        if (person.Role == "admin") return Results.Forbid();
        if (person.Status != "active") return Error(409, "Сначала проверьте заявку на регистрацию.");
        if (person.Role == "student" && input.Role == "staff"
            && await db.Bookings.AnyAsync(b => b.StudentId == person.Id && (b.Status == "booked" || b.Status == "issued")))
            return Error(409, "У студента есть активные бронирования.");
        person.Name = name;
        person.Email = email;
        person.Role = input.Role;
        person.StudyGroupId = input.Role == "student" ? input.StudyGroupId : null;
        if (!string.IsNullOrEmpty(input.Password)) person.PasswordHash = hasher.HashPassword(person, input.Password);
        if (input.Id is null) db.People.Add(person);
        try { await db.SaveChangesAsync(); }
        catch (DbUpdateException e) when (IsDuplicate(e)) { return Error(409, "Этот адрес уже используется."); }
        return Results.Ok(new { person.Id });
    }

    static async Task<IResult> SaveEquipment(EquipmentForm input, LabDb db)
    {
        var name = input.Name?.Trim() ?? "";
        var code = input.Code?.Trim().ToUpperInvariant() ?? "";
        var description = input.Description?.Trim() ?? "";
        if (name.Length is < 2 or > 120 || code.Length is < 2 or > 32 || description.Length > 500
            || !await db.Labs.AnyAsync(x => x.Id == input.LabId)
            || !await db.Categories.AnyAsync(x => x.Id == input.CategoryId))
            return Error(400, "Проверьте название, инвентарный код, лабораторию и категорию.");
        var item = input.Id is int id ? await db.Equipment.FindAsync(id) : new Equipment();
        if (item is null) return Results.NotFound();
        item.Name = name;
        item.Code = code;
        item.Description = description;
        item.LabId = input.LabId;
        item.CategoryId = input.CategoryId;
        if (input.Id is null) db.Equipment.Add(item);
        try { await db.SaveChangesAsync(); }
        catch (DbUpdateException e) when (IsDuplicate(e)) { return Error(409, "Этот инвентарный код уже занят."); }
        return Results.Ok(new { item.Id });
    }

    static bool PasswordValid(string? value) => value is { Length: >= 10 and <= 128 };
    static bool ValidEmail(string email) => email.Length <= 160
        && MailAddress.TryCreate(email, out var address) && address.Address == email;
    static bool IsDuplicate(DbUpdateException error) => error.InnerException is PostgresException { SqlState: "23505" };
    static IResult Error(int status, string message) => Results.Json(new { message }, statusCode: status);
}

record PasswordChange(string? CurrentPassword, string? NewPassword);
record StudentRegistration(string? Name, string? Email, string? Password, string? StudentCard, int StudyGroupId);
record RepairOpen(int EquipmentId, string? Details);
record RepairResolve(string? Resolution);
record PersonForm(int? Id, string? Name, string? Email, string? Role, int? StudyGroupId, string? Password);
record EquipmentForm(int? Id, string? Name, string? Code, string? Description, int LabId, int CategoryId);
