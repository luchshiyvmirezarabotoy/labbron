FROM node:24-bookworm-slim AS ui
WORKDIR /ui
COPY ui/package*.json ./
RUN npm ci
COPY ui/ .
RUN npm run build
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
COPY LabBron.csproj .
RUN dotnet restore
COPY Program.cs LabDb.cs Operations.cs ./
COPY --from=ui /ui/dist ./wwwroot
RUN dotnet publish -c Release -o /publish --no-restore
FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=build /publish .
USER app
ENTRYPOINT ["dotnet", "LabBron.dll"]

